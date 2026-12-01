import test from "node:test";
import assert from "node:assert/strict";
import { activityClasses, activitySequence, memoryActivity } from "../src/emulator/MemoryActivity.ts";
import { MemoryState } from "../src/emulator/MemoryState.ts";
import { TraceState } from "../src/emulator/TraceState.ts";
import { TraceReader, parseTraceMap } from "../src/emulator/TraceReader.ts";
const event = (seq, kind, value = 640, auxiliary = 0) => ({ seq, kind, ticks: "10", tid: 1, value,
    state: kind === 10 || kind === 18 ? 0 : 0x8048000, priority: auxiliary,
    nice: 0, flags: 0, vruntime: "0", name: "" });
const snapshot = (batch, lost = 0) => ({ status: "active", published: batch.at(-1)?.seq ?? 0,
    lost, tickHz: 100, scheduler: 0, batch, events: batch.slice(-64) });

test("faults do not allocate RAM; successful load, eviction and release have distinct states", () => {
    const state = new MemoryState(); state.consume(snapshot([event(1, 10, 640, 8)]));
    const fault = state.consume(snapshot([event(2, 11, 0xffffffff)]));
    assert.ok(fault.frames.every(f => f.state === "free"));
    assert.equal(state.consume(snapshot([event(3, 12)])).frames[0].state, "filling");
    const loaded = state.consume(snapshot([event(4, 13)]));
    assert.equal(loaded.frames[0].state, "loaded");
    assert.equal(state.consume(snapshot([event(5, 15)])).frames[0].state, "free");
    state.consume(snapshot([event(6, 12)]));
    assert.equal(state.consume(snapshot([event(7, 14)])).frames[0].state, "free");
    assert.equal(loaded.frames[0].state, "loaded");
    const stopped = state.consume({ ...snapshot([]), status: "stopped" });
    assert.equal(stopped.status, "incomplete"); assert.ok(stopped.frames.every(f => f.state === "unknown"));
});

test("swap slots are released both on swap-in and process teardown", () => {
    const state = new MemoryState(); state.consume(snapshot([event(1, 10, 640, 8)]));
    state.consume(snapshot([event(2, 12), event(3, 13)]));
    assert.deepEqual(state.consume(snapshot([event(4, 16, 640, 7)])).swap, [7]);
    assert.deepEqual(state.consume(snapshot([event(5, 17, 640, 7)])).swap, []);
    state.consume(snapshot([event(6, 16, 640, 8)]));
    assert.deepEqual(state.consume(snapshot([event(7, 18, 0xffffffff, 8)])).swap, []);
});

test("loss marks older cells unknown and does not invent empty RAM", () => {
    const state = new MemoryState(); state.consume(snapshot([event(1, 10, 640, 8), event(2, 12), event(3, 13)]));
    const after = state.consume(snapshot([event(5, 13, 641)], 1));
    assert.equal(after.status, "incomplete"); assert.equal(after.frames[0].state, "unknown");
    assert.equal(after.frames[1].state, "loaded"); assert.equal(after.lost, 1);
});

test("VM history is bounded and a new instance starts empty", () => {
    const state = new MemoryState(); state.consume(snapshot([event(1, 10, 640, 8)]));
    let result;
    for (let seq = 2; seq < 1200; seq++) result = state.consume(snapshot([event(seq, 11, 0xffffffff)]));
    assert.equal(result.history.length, 1024); assert.equal(result.discarded, 175);
    assert.equal(new MemoryState().consume(snapshot([])).frames.length, 0);
});

test("large VM ring parses extended capabilities and preserves the original thread model", () => {
    const map = { version: 2, physicalAddress: 0x40000, byteLength: 131112, diskSha256: "a".repeat(64) };
    assert.deepEqual(parseTraceMap(map), map);
    const bytes = new Uint8Array(map.byteLength), view = new DataView(bytes.buffer);
    [0x43525450, 2, 40, 64, 2048, 1, 0, 100, 262143, 0].forEach((n, i) => view.setUint32(i * 4, n, true));
    view.setUint32(40, 1, true); view.setUint32(44, 10, true); view.setBigInt64(48, 10n, true);
    view.setInt32(56, 1, true); view.setUint32(60, 640, true); view.setInt32(68, 8, true);
    const parsed = new TraceReader(map, () => bytes).poll(); assert.equal(parsed.status, "active");
    assert.equal(parsed.batch[0].kind, 10);
    const ordinary = (seq, kind, value = 0) => ({ ...event(seq, kind, value), state: 0xffffffff, priority: 0 });
    const events = [ordinary(1, 2, 1), { ...event(2, 3), state: 0, priority: 31, name: "main" }, ordinary(3, 4, 1),
        ordinary(4, 1), event(5, 10, 640, 8), event(6, 11, 0xffffffff), event(7, 12), event(8, 13), event(9, 14), ordinary(10, 9)];
    assert.equal(new TraceState().consume({ ...snapshot(events), status: "closed" }).integrity, "valid");
});


test("registered VM pages move through RAM and swap, then disappear on page destruction", () => {
    const state = new MemoryState(); state.consume(snapshot([event(1, 10, 640, 8)]));
    let model = state.consume(snapshot([event(2, 19, 0xffffffff)]));
    assert.equal(model.pages[0].state, "unloaded");
    model = state.consume(snapshot([event(3, 12), event(4, 13)])); assert.equal(model.pages[0].state, "ram");
    const before = model;
    model = state.consume(snapshot([event(5, 16, 640, 7), event(6, 15)])); assert.equal(model.pages[0].state, "swap");
    model = state.consume(snapshot([event(7, 12), { ...event(8, 17, 640, 7), state: 0 }, event(9, 13)]));
    assert.equal(model.pages[0].state, "ram"); assert.equal(model.pages[0].slot, null);
    model = state.consume(snapshot([event(10, 14), event(11, 20, 0xffffffff)])); assert.equal(model.pages.length, 0);
    assert.equal(before.pages[0].state, "ram");
});


test("dense final ticks do not discard the earlier memory timeline", () => {
    const state = new MemoryState();
    state.consume(snapshot([{ ...event(1, 10, 640, 8), ticks: "54" }]));
    state.consume(snapshot([{ ...event(2, 19, 0xffffffff), ticks: "55" }]));
    let result;
    for (let seq = 3; seq <= 2500; seq++) result = state.consume(snapshot([
        { ...event(seq, 11, 0xffffffff), ticks: seq < 100 ? "56" : "213" }]));
    assert.equal(result.history.length, 1024);
    assert.deepEqual([...new Set(result.history.map(scene => scene.event.ticks))], ["54", "55", "56", "213"]);
    assert.equal(result.history.find(scene => scene.event.ticks === "55").pages[0].state, "unloaded");
});


test("one tick keeps final RAM state and every fault/load/release in order", () => {
    const state = new MemoryState();
    const model = state.consume(snapshot([event(1, 10, 640, 8), event(2, 19, 0xffffffff),
        event(3, 11, 0xffffffff), event(4, 12), event(5, 13), event(6, 14)]));
    const activity = memoryActivity(model, "10");
    assert.equal(model.frames[0].state, "free");
    assert.deepEqual(activity.counts, { fault: 1, load: 1, free: 1, evict: 0 });
    assert.equal(activitySequence(activity.pages.get("1:134512640")), "등록 → 폴트 → 확보 → 적재 → 해제");
    assert.equal(activitySequence(activity.frames.get(640)), "확보 → 적재 → 해제");
    assert.match(activityClasses(activity.frames.get(640)), /tick-loaded/);
    assert.match(activityClasses(activity.frames.get(640)), /tick-freed/);
    assert.match(activityClasses(activity.pages.get("1:134512640")), /tick-fault/);
});

test("tick activity survives snapshot compression and does not mix with neighboring ticks", () => {
    const state = new MemoryState();
    const before = state.consume(snapshot([event(1, 10, 640, 8), event(2, 11, 0xffffffff)]));
    const events = Array.from({ length: 2000 }, (_, index) => ({ ...event(index + 3, 11, 0xffffffff), ticks: "11" }));
    const model = state.consume(snapshot(events));
    assert.equal(memoryActivity(model, "10").counts.fault, 1);
    assert.equal(memoryActivity(model, "11").counts.fault, 2000);
    assert.equal(memoryActivity(model, "12").counts.fault, 0);
    assert.equal(memoryActivity(model, "11", 4).counts.fault, 2);
    assert.equal(before.tickEvents.length, 1);
    assert.equal(before.tickEvents[0].events.length, 2);
});

test("later polls within the same tick preserve prior views and event ordering", () => {
    const state = new MemoryState();
    const before = state.consume(snapshot([event(1, 10, 640, 8), event(2, 12)]));
    const model = state.consume(snapshot([event(3, 13), event(4, 14)]));
    assert.equal(memoryActivity(before, "10").counts.load, 0);
    assert.equal(memoryActivity(model, "10").counts.load, 1);
    assert.deepEqual(model.tickEvents[0].events.map(event => event.seq), [1, 2, 3, 4]);
});

test("tick activity reports missing records rather than claiming complete transitions", () => {
    const state = new MemoryState(); state.consume(snapshot([event(1, 10, 640, 8)]));
    const model = state.consume(snapshot([event(3, 11, 0xffffffff)], 1));
    assert.equal(memoryActivity(model, "10").incomplete, true);
});

test("tick event retention drops whole old ticks when the tick limit is reached", () => {
    const state = new MemoryState();
    const model = state.consume(snapshot([event(1, 10, 640, 8), ...Array.from({ length: 1030 }, (_, index) =>
        ({ ...event(index + 2, 11, 0xffffffff), ticks: String(index + 11) }))]));
    assert.equal(model.tickEvents.length, 1024);
    assert.equal(model.tickEvents[0].tick, "17");
    assert.equal(memoryActivity(model, "16").incomplete, true);
    assert.equal(memoryActivity(model, "17").incomplete, false);
    assert.equal(model.tickEvents.at(-1).tick, "1040");
});


test("unchanged page and swap snapshots are reused without changing earlier scenes", () => {
    const state = new MemoryState();
    const before = state.consume(snapshot([event(1, 10, 640, 8), event(2, 19, 0xffffffff), event(3, 11, 0xffffffff)]));
    const repeated = state.consume(snapshot([event(4, 11, 0xffffffff)]));
    assert.equal(repeated.pages, before.pages);
    assert.equal(repeated.swap, before.swap);
    const loaded = state.consume(snapshot([event(5, 12), event(6, 13)]));
    assert.notEqual(loaded.pages, before.pages);
    assert.equal(before.pages[0].state, "fault");
    assert.equal(loaded.pages[0].state, "ram");
});

test("dense tick retention trims batches to the event cap and preserves returned views", () => {
    const state = new MemoryState();
    let seq = 1;
    state.consume(snapshot([event(seq, 10, 640, 8)]));
    const faults = count => Array.from({ length: count }, () => event(++seq, 11, 0xffffffff));
    const before = state.consume(snapshot(faults(65535)));
    const after = state.consume(snapshot(faults(2048)));
    assert.equal(before.tickEvents[0].events.length, 65536);
    assert.equal(before.tickEvents[0].events[0].seq, 1);
    assert.equal(before.tickEvents[0].incomplete, false);
    assert.equal(after.tickEvents[0].events.length, 65536);
    assert.equal(after.tickEvents[0].events[0].seq, 2049);
    assert.equal(after.tickEvents[0].incomplete, true);
    const later = state.consume(snapshot([{ ...event(++seq, 11, 0xffffffff), ticks: "11" }]));
    assert.equal(later.tickEvents.length, 1);
    assert.equal(later.tickEvents[0].tick, "11");
    assert.equal(memoryActivity(later, "10").incomplete, true);
});


test("CPU-only batches reuse the memory view while advancing sequence and reporting gaps", () => {
    const state = new MemoryState();
    const before = state.consume(snapshot([event(1, 10, 640, 8)]));
    assert.equal(state.consume(snapshot([event(2, 6), event(3, 6)])), before);
    assert.equal(state.consume(snapshot([event(4, 6)])), before);
    const gap = state.consume(snapshot([event(6, 6)], 1));
    assert.notEqual(gap, before);
    assert.equal(gap.status, "incomplete");
    assert.equal(gap.lost, 1);
    assert.equal(before.status, "ready");
});

test("CPU-only batches do not hide memory source completion or forced stop", () => {
    const state = new MemoryState();
    const before = state.consume(snapshot([event(1, 10, 640, 8)]));
    const closed = state.consume({ ...snapshot([event(2, 6)]), status: "closed" });
    assert.notEqual(closed, before);
    assert.equal(closed.source, "closed");
    assert.equal(closed.status, "ready");
    const stopped = state.consume({ ...snapshot([]), status: "stopped" });
    assert.equal(stopped.status, "incomplete");
});


test("lost swap-out remains unknown through eviction, fault and allocation until a confirmed load", () => {
    const state = new MemoryState();
    state.consume(snapshot([event(1, 10, 640, 8), event(2, 19, 0xffffffff), event(3, 12), event(4, 13)]));
    let model = state.consume(snapshot([event(6, 15)], 1));
    assert.equal(model.frames[0].state, "free");
    assert.equal(model.pages[0].state, "unknown");
    assert.equal(model.pages[0].slot, "unknown");
    model = state.consume(snapshot([event(7, 11, 0xffffffff), event(8, 12), event(9, 14)], 1));
    assert.equal(model.pages[0].state, "unknown");
    assert.equal(model.pages[0].slot, "unknown");
    model = state.consume(snapshot([event(10, 12), event(11, 13)], 1));
    assert.equal(model.pages[0].state, "ram");
    assert.equal(model.pages[0].slot, null);
    model = state.consume(snapshot([event(12, 14)], 1));
    assert.equal(model.pages[0].state, "unloaded");
});

test("known registration and swap-out can establish backing again after loss", () => {
    const state = new MemoryState();
    state.consume(snapshot([event(1, 10, 640, 8)]));
    state.consume(snapshot([event(3, 6)], 1));
    let model = state.consume(snapshot([event(4, 19, 0xffffffff), event(5, 12), event(6, 14)], 1));
    assert.equal(model.pages[0].state, "unloaded");
    assert.equal(model.pages[0].slot, null);
    model = state.consume(snapshot([event(7, 12), event(8, 13), event(9, 16, 640, 7), event(10, 15)], 1));
    assert.equal(model.pages[0].state, "swap");
    assert.equal(model.pages[0].slot, 7);
});
