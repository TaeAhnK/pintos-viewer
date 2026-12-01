import test from "node:test";
import assert from "node:assert/strict";
import { FileState, filePath } from "../src/emulator/FileState.ts";
import { MemoryState } from "../src/emulator/MemoryState.ts";
import { TraceReader } from "../src/emulator/TraceReader.ts";
const event = (seq, kind, inode = 1, parent = 0, size = 0, name = "", directory = false) => ({
    seq, kind, ticks: "10", tid: 1, value: inode, state: parent, priority: size, nice: 0,
    flags: directory ? 1 : 0, vruntime: "0", name,
});
const snapshot = (batch, status = "active", lost = 0) => ({ status, published: batch.at(-1)?.seq ?? 0,
    lost, tickHz: 100, scheduler: 0, batch, events: batch });
const initial = () => [event(1, 21), event(2, 22, 5, 1, 64, "sample"), event(3, 25)];

test("files are collected from the initial namespace and update on create, growth and removal", () => {
    const state = new FileState(); const before = state.consume(snapshot(initial()));
    assert.equal(before.status, "ready"); assert.equal(before.files[0].size, 64);
    const after = state.consume(snapshot([event(4, 24, 5, 0, 100), event(5, 22, 6, 1, 0, "new")]));
    assert.equal(after.files.find(f => f.inode === 5).size, 100);
    assert.equal(before.files[0].size, 64);
    const removed = state.consume(snapshot([event(6, 23, 5, 1, 0, "sample"), event(7, 24, 5, 0, 200)]));
    assert.deepEqual(removed.files.map(f => f.name), ["new"]);
});

test("paths use directory identities, detect missing parents and terminate on cycles", () => {
    const state = new FileState(); state.consume(snapshot(initial()));
    const model = state.consume(snapshot([event(4, 22, 6, 1, 0, "a", true), event(5, 22, 7, 6, 512, "b")]));
    const file = model.files.find(f => f.inode === 7);
    assert.equal(filePath(file, new Map(model.files.map(entry => [entry.inode, entry])), model.root), "/a/b");
    assert.equal(filePath(file, new Map(), model.root), "?/b");
    assert.ok(filePath({ ...file, parent: 7 }, new Map(model.files.map(entry => [entry.inode, entry])), model.root).startsWith("?/"));
});

test("partial snapshots, loss, premature stop and missing support stay distinguishable", () => {
    const partial = new FileState().consume(snapshot([event(1, 21), event(2, 26), event(3, 25)]));
    assert.equal(partial.status, "incomplete");
    assert.equal(new FileState().consume(snapshot([event(1, 21)], "closed")).status, "incomplete");
    assert.equal(new FileState().consume(snapshot([], "closed")).status, "unsupported");
    const state = new FileState(); state.consume(snapshot(initial()));
    assert.equal(state.consume(snapshot([event(5, 22, 8, 1, 0, "late")], "active", 1)).status, "incomplete");
    assert.equal(state.consume(snapshot([], "stopped", 1)).status, "incomplete");
});

test("file retention is bounded and inode reuse does not retain old names", () => {
    const state = new FileState(); state.consume(snapshot(initial()));
    state.consume(snapshot([event(4, 23, 5, 1, 0, "sample")]));
    assert.equal(state.consume(snapshot([event(5, 22, 5, 1, 10, "reused")])).files[0].name, "reused");
    let model;
    for (let i = 0; i < 300; i++) model = state.consume(snapshot([event(i + 6, 22, i + 10, 1, 0, "file")]));
    assert.equal(model.files.length, 256); assert.equal(model.status, "incomplete");
});

test("extended reader accepts real filename fields and keeps non-page events out of memory history", () => {
    const map = { version: 2, physicalAddress: 0x40000, byteLength: 131112, diskSha256: "a".repeat(64) };
    const bytes = new Uint8Array(map.byteLength), view = new DataView(bytes.buffer);
    [0x43525450, 2, 40, 64, 2048, 1, 0, 100, 67108863, 0].forEach((n, i) => view.setUint32(i * 4, n, true));
    view.setUint32(40, 1, true); view.setUint32(44, 22, true); view.setBigInt64(48, 10n, true);
    view.setInt32(56, 1, true); view.setUint32(60, 5, true); view.setUint32(64, 1, true); view.setInt32(68, 123, true);
    bytes.set(new TextEncoder().encode("example"), 88);
    const result = new TraceReader(map, () => bytes).poll(); assert.equal(result.status, "active");
    assert.equal(result.batch[0].name, "example");
    assert.equal(new MemoryState().consume(result).history.length, 0);
});


test("CPU-only batches reuse file views without hiding gaps or terminal status", () => {
    const state = new FileState();
    const before = state.consume(snapshot(initial()));
    assert.equal(state.consume(snapshot([event(4, 6), event(5, 6)])), before);
    const updated = state.consume(snapshot([event(6, 24, 5, 0, 100)]));
    assert.equal(updated.status, "ready");
    assert.equal(updated.files[0].size, 100);
    assert.equal(before.files[0].size, 64);
    const gap = state.consume(snapshot([event(8, 6)], "active", 1));
    assert.equal(gap.status, "incomplete");
    assert.equal(gap.lost, 1);
    const stopped = new FileState();
    const ready = stopped.consume(snapshot(initial()));
    const final = stopped.consume(snapshot([event(4, 6)], "stopped"));
    assert.notEqual(final, ready);
    assert.equal(final.status, "incomplete");
});
