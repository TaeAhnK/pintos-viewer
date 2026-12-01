import test from "node:test";
import assert from "node:assert/strict";
import { analysisAt, cursorPoint, timelinePoints } from "../src/emulator/AnalysisTimeline.ts";
import { TraceState, emptyModel } from "../src/emulator/TraceState.ts";
import { MemoryState, emptyMemory } from "../src/emulator/MemoryState.ts";
import { FileState, emptyFiles } from "../src/emulator/FileState.ts";
const event = (seq, kind, fields = {}) => ({ seq, kind, ticks: "10", tid: 1, value: 0,
    state: 0, priority: 0, nice: 0, flags: 0, vruntime: "0", name: "", ...fields });
const snapshot = batch => ({ status: "active", published: batch.at(-1)?.seq ?? 0,
    lost: 0, tickHz: 100, scheduler: 0, batch, events: batch });

function fixture() {
    const events = [event(1, 10, { value: 640, priority: 2 }), event(2, 19, { state: 4096 }),
        event(3, 21, { value: 1 }), event(4, 22, { value: 2, state: 1, name: "demo" }),
        event(5, 25), event(6, 12, { value: 640, state: 4096 }), event(7, 13, { value: 640, state: 4096 }),
        event(8, 20, { state: 4096 }), event(9, 23, { value: 2 })];
    return { cpu: emptyModel(), memory: new MemoryState().consume(snapshot(events)), files: new FileState().consume(snapshot(events)) };
}

test("shared cursor preserves event order within one tick and never shows future pages or files", () => {
    const { cpu, memory, files } = fixture();
    const points = timelinePoints(cpu, memory, files);
    assert.deepEqual(points.map(p => p.seq), [1,2,3,4,5,6,7,8,9]);
    let view = analysisAt(cpu, memory, files, cursorPoint(points, 2));
    assert.equal(view.memory.pages[0].state, "unloaded");
    assert.equal(view.files.files.length, 0);
    view = analysisAt(cpu, memory, files, cursorPoint(points, 6));
    assert.equal(view.memory.frames[0].state, "filling");
    assert.equal(view.files.files[0].name, "demo");
    view = analysisAt(cpu, memory, files, cursorPoint(points, 8));
    assert.equal(view.memory.pages.length, 0);
    assert.equal(view.files.files.length, 1);
    assert.equal(analysisAt(cpu, memory, files, null).files.files.length, 0);
});

test("before a subsystem begins its view is empty rather than its first future snapshot", () => {
    const { cpu, memory, files } = fixture();
    const view = analysisAt(cpu, memory, files, { seq: 0, tick: "0" });
    assert.equal(view.cpu.integrity, "waiting");
    assert.deepEqual(view.memory.frames, []);
    assert.deepEqual(view.files.files, []);
});

test("shared history clamps to the range retained by all bounded histories", () => {
    const cpu = emptyModel(), memory = emptyMemory(), files = emptyFiles();
    memory.history = Array.from({ length: 1024 }, (_, i) => ({ event: event(i + 100, 11) }));
    files.history = [{ seq: 1, tick: "0" }, { seq: 120, tick: "10" }];
    const points = timelinePoints(cpu, memory, files);
    assert.equal(points[0].seq, 100);
    assert.equal(cursorPoint(points, 1).seq, 100);
    assert.equal(cursorPoint(points, null), null);
});

test("a gap in another subsystem records invalidation at the shared cursor", () => {
    const memoryState = new MemoryState(), fileState = new FileState();
    const first = [event(1, 10, { value: 640, priority: 2 }), event(2, 21, { value: 1 }), event(3, 25)];
    memoryState.consume(snapshot(first)); fileState.consume(snapshot(first));
    const gap = snapshot([event(5, 6)]);
    const memory = memoryState.consume(gap), files = fileState.consume(gap);
    const view = analysisAt(emptyModel(), memory, files, { seq: 5, tick: "10" });
    assert.equal(view.memory.status, "incomplete");
    assert.equal(view.memory.frames[0].state, "unknown");
    assert.equal(view.files.status, "incomplete");
    const cpuState = new TraceState();
    cpuState.consume(snapshot([event(1, 2, { value: 1 })]));
    const cpu = cpuState.consume(snapshot([event(3, 11)]));
    assert.equal(cpu.history.at(-1).lastSeq, 3);
    assert.equal(cpu.history.at(-1).integrity, "incomplete");
});

test("the final cursor preserves forced-stop invalidation even without a new guest event", () => {
    const state = new TraceState();
    state.consume(snapshot([event(1, 2, { value: 1 }), event(2, 3), event(3, 4, { value: 1 })]));
    const cpu = state.consume({ ...snapshot([]), status: "stopped" });
    const view = analysisAt(cpu, emptyMemory(), emptyFiles(), { seq: 3, tick: "10" });
    assert.equal(view.cpu.integrity, "incomplete");
    assert.equal(view.cpu.openSegment, null);
});


test("a pinned cursor marks compressed memory scenes unknown instead of showing an older free frame", () => {
    const cpuState = new TraceState(), memoryState = new MemoryState();
    const initial = [event(1, 2, { value: 1, ticks: "9" }), event(2, 3, { ticks: "9" }),
        event(3, 4, { value: 1, ticks: "9" }), event(4, 1, { ticks: "9" }),
        event(5, 10, { value: 640, priority: 1, ticks: "9" }),
        event(6, 12, { value: 640, state: 4096 }), event(7, 13, { value: 640, state: 4096 }),
        event(8, 6, { state: 1 }), event(9, 6)];
    const beforeCpu = cpuState.consume(snapshot(initial));
    const beforeMemory = memoryState.consume(snapshot(initial));
    const point = { seq: 9, tick: "10" };
    const before = analysisAt(beforeCpu, beforeMemory, emptyFiles(), point);
    assert.equal(before.memory.frames[0].state, "loaded");
    const more = Array.from({ length: 1100 }, (_, index) => event(index + 10, 11, { value: 0xffffffff, state: 4096 }));
    const cpu = cpuState.consume(snapshot(more)), memory = memoryState.consume(snapshot(more));
    assert.ok(timelinePoints(cpu, memory, emptyFiles()).some(item => item.seq === 9));
    const after = analysisAt(cpu, memory, emptyFiles(), point);
    assert.equal(after.memory.status, "incomplete");
    assert.equal(after.memory.frames[0].state, "unknown");
    assert.equal(after.memoryEvent, undefined);
    assert.equal(before.memory.frames[0].state, "loaded");
    assert.equal(beforeMemory.history[0].validUntilSeq, undefined);
    const earlier = analysisAt(cpu, memory, emptyFiles(), { seq: 5, tick: "9" });
    assert.equal(earlier.memory.status, "ready");
    assert.equal(earlier.memory.frames[0].state, "free");
    const scene = memory.history[1];
    const retained = analysisAt(cpu, memory, emptyFiles(), { seq: scene.event.seq, tick: scene.event.ticks });
    assert.equal(retained.memory.status, "ready");
    assert.equal(retained.memory.frames[0].state, "loaded");
    assert.equal(memory.history.length, 1024);
});
