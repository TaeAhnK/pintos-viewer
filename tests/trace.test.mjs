import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TraceReader, parseTraceMap, UnsupportedTraceError } from "../src/emulator/TraceReader.ts";
import { TraceState } from "../src/emulator/TraceState.ts";

const map = { version: 2, physicalAddress: 0x40000, byteLength: 16424, diskSha256: "a".repeat(64) };
const event = (seq, kind, tid = 1, state = 0xffffffff, extra = {}) => ({
    seq, kind, tid, state, ticks: "10", value: 0, priority: state === 0xffffffff ? 0 : 31,
    nice: 0, flags: 0, vruntime: "0", name: state === 0xffffffff ? "" : "main", ...extra,
});
const baseline = () => [event(1, 2, 1, undefined, { value: 2 }), event(2, 3, 1, 0),
    event(3, 3, 2, 2, { flags: 1, priority: 0, name: "idle" }), event(4, 4, 1, undefined, { value: 2 }), event(5, 1)];
const scenario = () => [...baseline(), event(6, 5, 3, 2, { name: "worker" }),
    event(7, 6, 3, 1, { name: "worker" }), event(8, 6, 1, 1),
    event(9, 7, 3, 0, { value: 1, name: "worker", ticks: "11" }),
    event(10, 8, 3, 3, { name: "worker", ticks: "12" }),
    event(11, 7, 1, 0, { value: 3, ticks: "12" }), event(12, 9, 1, undefined, { ticks: "12" })];
const snapshot = (batch, status = "active", lost = 0) => ({ status, published: batch.at(-1)?.seq ?? 0,
    lost, tickHz: 100, scheduler: 0, events: batch.slice(-64), batch });
function memory(events, { published = events.at(-1)?.seq ?? 0, closed = 0 } = {}) {
    const bytes = new Uint8Array(16424), view = new DataView(bytes.buffer);
    [0x43525450, 2, 40, 64, 256, published, closed, 100, 511, 0].forEach((v, i) => view.setUint32(i * 4, v, true));
    for (const e of events) {
        const p = 40 + ((e.seq - 1) % 256) * 64;
        view.setUint32(p, e.seq, true); view.setUint32(p + 4, e.kind, true);
        view.setBigInt64(p + 8, BigInt(e.ticks), true); view.setInt32(p + 16, e.tid, true);
        view.setUint32(p + 20, e.value, true); view.setUint32(p + 24, e.state, true);
        view.setInt32(p + 28, e.priority, true); view.setInt32(p + 32, e.nice, true);
        view.setUint32(p + 36, e.flags, true); view.setBigUint64(p + 40, BigInt(e.vruntime), true);
        bytes.set(new TextEncoder().encode(e.name).slice(0, 15), p + 48);
    }
    return bytes;
}

test("metadata validates version, address range, fixed geometry and hash", () => {
    assert.deepEqual(parseTraceMap(map), map);
    assert.throws(() => parseTraceMap({ ...map, version: 99 }), UnsupportedTraceError);
    for (const change of [{ physicalAddress: -1 }, { physicalAddress: 4194303 }, { byteLength: 24 }, { diskSha256: "bad" }]) {
        assert.throws(() => parseTraceMap({ ...map, ...change }));
    }
});

test("reader parses a complete published snapshot and keeps BigInt precision", () => {
    const events = scenario().map(e => ({ ...e, ticks: "9007199254740993", vruntime: "18446744073709551615" }));
    const reader = new TraceReader(map, () => memory(events, { closed: 1 }));
    const result = reader.poll();
    assert.equal(result.status, "closed"); assert.equal(result.batch.length, 12);
    assert.equal(result.batch[0].ticks, "9007199254740993");
    assert.equal(result.batch[0].vruntime, "18446744073709551615");
    assert.deepEqual(reader.finish().batch, []); assert.equal(reader.poll(), null);
});

test("unsupported version is separate from malformed data and disabled trace", () => {
    const bytes = memory([]); new DataView(bytes.buffer).setUint32(4, 99, true);
    assert.equal(new TraceReader(map, () => bytes).poll().status, "unsupported");
    const disabled = new TraceReader(map, () => new Uint8Array(16424));
    assert.equal(disabled.poll(), null); assert.equal(disabled.finish().status, "unsupported");
    for (const offset of [8, 12, 16, 28, 32]) {
        const broken = memory([]); new DataView(broken.buffer).setUint32(offset, 0, true);
        assert.equal(new TraceReader(map, () => broken).poll().status, "error");
    }
});

test("unpublished trailing record is ignored; truncated or corrupt snapshots fail atomically", () => {
    const bytes = memory([event(1, 1), event(2, 1)], { published: 1 });
    assert.equal(new TraceReader(map, () => bytes).poll().batch.length, 1);
    const short = new TraceReader(map, () => bytes.slice(0, -1)).poll();
    assert.equal(short.status, "error"); assert.deepEqual(short.batch, []);
    const broken = memory(scenario()); new DataView(broken.buffer).setUint32(40 + 64, 99, true);
    const corrupt = new TraceReader(map, () => broken).poll();
    assert.equal(corrupt.status, "error"); assert.deepEqual(corrupt.batch, []);
});

test("writer interrupted during ring overwrite is retried before counting loss", () => {
    const events = Array.from({ length: 256 }, (_, i) => event(i + 1, 1));
    let bytes = memory(events); new DataView(bytes.buffer).setUint32(40, 257, true);
    const reader = new TraceReader(map, () => bytes);
    assert.equal(reader.poll(), null);
    bytes = memory([...events, event(257, 1)]);
    const result = reader.poll(); assert.equal(result.lost, 1); assert.equal(result.batch.length, 256);
    assert.equal(result.batch[0].seq, 2); assert.equal(result.batch.at(-1).seq, 257);
    assert.equal(result.events.length, 64);
});

test("record kind, thread fields, name termination and published sequence are checked", () => {
    const cases = [e => { e.kind = 99; }, e => { e.state = 5; }, e => { e.priority = 64; },
        e => { e.nice = 21; }, e => { e.flags = 2; }, e => { e.tid = 0; }, e => { e.ticks = "-1"; }];
    for (const mutate of cases) {
        const e = event(1, 3, 1, 0); mutate(e);
        assert.equal(new TraceReader(map, () => memory([e])).poll().status, "error");
    }
    const bytes = memory([event(1, 3, 1, 0)]); bytes[40 + 63] = 1;
    assert.equal(new TraceReader(map, () => bytes).poll().status, "error");
});

test("all batch boundaries preserve the same reconstructed state and intervals", () => {
    const events = scenario();
    const expected = new TraceState().consume(snapshot(events, "closed"));
    assert.equal(expected.integrity, "valid"); assert.equal(expected.currentTid, 1);
    assert.equal(expected.threads.find(t => t.tid === 3).knownState, 3);
    assert.deepEqual(expected.segments.map(s => [s.tid, s.startTick, s.endTick]), [[1, "10", "11"], [3, "11", "12"], [1, "12", "12"]]);
    for (let split = 1; split < events.length; split++) {
        const model = new TraceState(); model.consume(snapshot(events.slice(0, split)));
        assert.deepEqual(model.consume(snapshot(events.slice(split), "closed")), expected);
    }
});

test("initial state is not published until snapshot end; partial final snapshot stays incomplete", () => {
    const model = new TraceState(); const events = baseline();
    const partial = model.consume(snapshot(events.slice(0, 3)));
    assert.equal(partial.integrity, "initializing"); assert.equal(partial.threads.length, 0);
    const stopped = model.consume(snapshot([], "stopped"));
    assert.equal(stopped.integrity, "incomplete"); assert.equal(stopped.currentTid, null);
    assert.equal(stopped.threads.length, 0);
    const mismatch = baseline(); mismatch[3].value = 3;
    assert.equal(new TraceState().consume(snapshot(mismatch)).integrity, "incomplete");
});

test("loss invalidates the open interval and remains incomplete after later observations", () => {
    const model = new TraceState(); model.consume(snapshot(scenario().slice(0, 8)));
    const result = model.consume(snapshot(scenario().slice(9), "closed", 1));
    assert.equal(result.integrity, "incomplete"); assert.equal(result.lost, 1);
    assert.equal(result.segments[0].endTick, null);
    assert.equal(result.threads.find(t => t.tid === 2).knownState, null);
    const initialLoss = new TraceState().consume(snapshot(scenario().slice(3), "closed", 3));
    assert.equal(initialLoss.integrity, "incomplete");
});

test("forced stop never invents an end time; closed without trace-end is incomplete", () => {
    const model = new TraceState(); model.consume(snapshot(baseline()));
    const stopped = model.consume(snapshot([], "stopped"));
    assert.equal(stopped.integrity, "incomplete"); assert.equal(stopped.segments[0].endTick, null);
    assert.equal(new TraceState().consume(snapshot(baseline(), "closed")).integrity, "incomplete");
    for (const status of ["unsupported", "error"]) {
        assert.equal(new TraceState().consume({ ...snapshot([], status), message: "unavailable" }).integrity, status);
    }
});

test("duplicate sequence, decreasing time and inconsistent CPU transitions are rejected", () => {
    const duplicate = [...baseline(), baseline()[4]];
    assert.equal(new TraceState().consume(snapshot(duplicate)).integrity, "error");
    const time = scenario(); time[8].ticks = "9";
    assert.equal(new TraceState().consume(snapshot(time)).integrity, "error");
    const cpu = scenario(); cpu[8].value = 99;
    assert.equal(new TraceState().consume(snapshot(cpu, "closed")).integrity, "incomplete");
});

test("captured Pintos priority-preempt trace distinguishes five self-reschedules from CPU switches", () => {
    const events = JSON.parse(readFileSync(new URL("./fixtures/priority-preempt.json", import.meta.url), "utf8"));
    const model = new TraceState(); let result;
    for (const e of events) result = model.consume(snapshot([e], e.kind === 9 ? "closed" : "active"));
    assert.equal(result.integrity, "valid"); assert.equal(result.lost, 0);
    assert.equal(result.segments.length, 3); assert.equal(result.threads.length, 3);
    assert.equal(events.filter(e => e.kind === 6 && e.state === 0).length, 5);
    assert.equal(result.threads.find(t => t.name === "high-priority").knownState, 3);
});

test("history and thread retention are bounded independently of guest loss", () => {
    const model = new TraceState(); model.consume(snapshot(baseline()));
    let seq = 5, result;
    for (let i = 0; i < 600; i++) {
        const batch = [event(++seq, 6, 1, 2), event(++seq, 7, 2, 0, { value: 1, flags: 1, name: "idle" }),
            event(++seq, 6, 1, 1), event(++seq, 6, 2, 2, { flags: 1, name: "idle" }), event(++seq, 7, 1, 0, { value: 2 })];
        result = model.consume(snapshot(batch));
    }
    assert.equal(result.integrity, "valid"); assert.equal(result.segments.length, 1024);
    assert.equal(result.discardedSegments, 176); assert.equal(result.lost, 0);
    assert.equal(result.history.length, 1024);
    assert.ok(result.history.every(scene => !Object.hasOwn(scene, "history")));
    const many = new TraceState(); many.consume(snapshot(baseline()));
    for (let i = 0; i < 300; i++) result = many.consume(snapshot([event(i + 6, 5, i + 3, 2)]));
    assert.equal(result.threads.length, 256); assert.equal(result.discardedThreads, 46);
    assert.equal(result.integrity, "incomplete");
});


test("model errors remain errors until a new run; returned views stay immutable", () => {
    const model = new TraceState(); const before = model.consume(snapshot(baseline()));
    const frozen = JSON.stringify(before);
    model.consume(snapshot(scenario().slice(5), "closed"));
    assert.equal(JSON.stringify(before), frozen);
    const broken = new TraceState(); broken.consume(snapshot([...baseline(), baseline()[4]]));
    assert.equal(broken.consume(snapshot([], "closed")).integrity, "error");
    assert.equal(new TraceState().consume(snapshot(scenario(), "closed")).integrity, "valid");
});

test("sequence exhaustion does not wrap into a valid new run", () => {
    const events = Array.from({ length: 256 }, (_, i) => event(0xffffffff - 255 + i, 1));
    const reader = new TraceReader(map, () => memory(events, { closed: 2 }));
    const result = reader.poll();
    assert.equal(result.status, "error"); assert.equal(result.published, 0xffffffff);
    assert.equal(result.batch.length, 256); assert.equal(reader.poll(), null);
    assert.equal(new TraceState().consume(result).integrity, "error");
});


test("CPU history keeps the state and intervals at each event without future changes", () => {
    const events = scenario(); const state = new TraceState();
    const result = state.consume(snapshot(events, "closed"));
    const worker = result.history.find(scene => scene.lastSeq === 9);
    assert.equal(worker.currentTid, 3); assert.equal(worker.lastTick, "11");
    assert.equal(worker.threads.find(thread => thread.tid === 3).knownState, 0);
    assert.equal(result.threads.find(thread => thread.tid === 3).knownState, 3);
    assert.equal(worker.segments.length, 1); assert.equal(result.segments.length, 3);
    assert.equal(worker.openSegment.tid, 3); assert.equal(worker.openSegment.endTick, null);
    assert.deepEqual(new TraceState().consume(snapshot([])).history, []);
});


test("retiring completed threads preserves the live CPU state beyond 256 creations", () => {
    const state = new TraceState();
    const before = state.consume(snapshot(baseline()));
    let seq = 5, model;
    for (let tid = 3; tid < 303; tid++) {
        model = state.consume(snapshot([
            event(++seq, 5, tid, 2), event(++seq, 6, tid, 1), event(++seq, 6, 1, 1),
            event(++seq, 7, tid, 0, { value: 1 }), event(++seq, 8, tid, 3),
            event(++seq, 7, 1, 0, { value: tid }),
        ]));
    }
    assert.equal(model.integrity, "valid");
    assert.equal(model.lost, 0);
    assert.equal(model.currentTid, 1);
    assert.equal(model.threads.find(thread => thread.tid === 1).knownState, 0);
    assert.equal(model.threads.find(thread => thread.tid === 2).knownState, 2);
    assert.equal(model.threads.length, 256);
    assert.equal(model.discardedThreads, 46);
    assert.ok(model.threads.every(thread => thread.knownState !== null));
    assert.equal(before.threads.length, 2);
    assert.equal(before.integrity, "valid");
});
