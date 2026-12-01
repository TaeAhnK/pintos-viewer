import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cpuActivity } from "../src/emulator/CpuActivity.ts";
import { TraceState, emptyModel } from "../src/emulator/TraceState.ts";
const event = (seq, kind, tid = 1, state = 0xffffffff, fields = {}) => ({ seq, kind, tid, state,
    ticks: seq < 6 ? "10" : "11", value: 0, priority: 31, nice: 0, flags: 0, vruntime: "0", name: `thread ${tid}`, ...fields });
const snapshot = batch => ({ status: "active", published: batch.at(-1)?.seq ?? 0,
    lost: 0, tickHz: 100, scheduler: 0, batch, events: batch });
function scenario() {
    return [event(1, 2, 1, undefined, { value: 2 }), event(2, 3, 1, 0), event(3, 3, 3, 2),
        event(4, 4, 1, undefined, { value: 2 }), event(5, 1), event(6, 6, 3, 1), event(7, 6, 1, 1),
        event(8, 7, 3, 0, { value: 1 }), event(9, 6, 3, 2), event(10, 7, 1, 0, { value: 3 })];
}

test("CPU tick order includes the carried owner and zero-tick runs in sequence", () => {
    const model = new TraceState().consume(snapshot(scenario()));
    const steps = cpuActivity(model, "11");
    assert.deepEqual(steps.map(step => step.tid), [1, 3, 1]);
    assert.equal(model.currentTid, 1);
    assert.equal(steps[1].scene.currentTid, 3);
    assert.equal(steps[1].scene.threads.find(thread => thread.tid === 1).knownState, 1);
    assert.equal(steps[2].scene.threads.find(thread => thread.tid === 3).knownState, 2);
    assert.equal(steps[1].scene.segments.length, 1);
});

test("a tick without a switch highlights only its actual owner and excludes future switches", () => {
    const model = new TraceState().consume(snapshot(scenario()));
    assert.deepEqual(cpuActivity(model, "10").map(step => step.tid), [1]);
    assert.deepEqual(cpuActivity(model, "12").map(step => step.tid), [1]);
    assert.equal(cpuActivity(model, "12")[0].scene.currentTid, 1);
    assert.deepEqual(cpuActivity(model, null), []);
});

test("captured Pintos self-reschedules do not invent extra CPU owners", () => {
    const events = JSON.parse(readFileSync(new URL("./fixtures/priority-preempt.json", import.meta.url), "utf8"));
    const model = new TraceState().consume({ ...snapshot(events), status: "closed" });
    const steps = cpuActivity(model, events.find(event => event.kind === 7).ticks);
    assert.deepEqual(steps.map(step => step.tid), [1, 3, 1]);
    assert.ok(steps.every(step => step.scene?.integrity === "valid"));
});

test("unknown ends do not invent ownership in later ticks and retired scenes cannot be selected", () => {
    const model = emptyModel();
    model.segments = [{ tid: 1, startSeq: 4, startTick: "10", endSeq: null, endTick: null }];
    assert.deepEqual(cpuActivity(model, "11"), []);
    assert.equal(cpuActivity(model, "10")[0].scene, undefined);
});


test("later loss preserves CPU ownership through its last confirmed tick", () => {
    const state = new TraceState();
    state.consume(snapshot([...scenario().slice(0, 5), event(6, 6, 1, 1), event(7, 6, 1, 0)]));
    // The missing seq 8 occurs after tick 11 was already observed.
    const model = state.consume({ ...snapshot([event(9, 11, 1, 0, { ticks: "12" })]), lost: 1 });
    assert.equal(model.integrity, "incomplete");
    assert.equal(model.segments[0].endTick, null);
    assert.equal(model.segments[0].observedThroughTick, "11");
    assert.deepEqual(cpuActivity(model, "11").map(step => step.tid), [1]);
    assert.equal(cpuActivity(model, "11")[0].scene.integrity, "valid");
    assert.deepEqual(cpuActivity(model, "12"), []);
    assert.deepEqual(cpuActivity(model, "13"), []);
});

test("forced stop preserves previously observed CPU ticks without inventing an end", () => {
    const state = new TraceState();
    state.consume(snapshot([...scenario().slice(0, 5), event(6, 11, 1, 0, { ticks: "15" })]));
    const model = state.consume({ ...snapshot([]), status: "stopped" });
    assert.equal(model.segments[0].endTick, null);
    assert.deepEqual(cpuActivity(model, "15").map(step => step.tid), [1]);
    assert.deepEqual(cpuActivity(model, "16"), []);
});
