import { emptyModel, type TraceModel } from "./TraceState.ts";
import { emptyMemory, type MemoryModel } from "./MemoryState.ts";
import { emptyFiles, type FileModel } from "./FileState.ts";

export type TimePoint = { seq: number; tick: string };

// A shared cursor uses guest event order, including order within one tick.
// Once a history rolls over, only offer the range supported by every model.
export function timelinePoints(cpu: TraceModel, memory: MemoryModel, files: FileModel): TimePoint[] {
    const histories = [cpu.history.map(scene => ({ seq: scene.lastSeq, tick: scene.lastTick! })),
        memory.history.map(scene => ({ seq: scene.event.seq, tick: scene.event.ticks })),
        files.history.map(scene => ({ seq: scene.seq, tick: scene.tick }))];
    const floor = Math.max(0, ...histories.filter(history => history.length >= 1024).map(history => history[0].seq));
    const points = new Map<number, TimePoint>();
    for (const history of histories) for (const point of history) if (point.seq >= floor) points.set(point.seq, point);
    return [...points.values()].sort((a, b) => a.seq - b.seq);
}

export function cursorPoint(points: TimePoint[], seq: number | null): TimePoint | null {
    if (seq === null || !points.length) return null;
    for (let index = points.length - 1; index >= 0; index--) if (points[index].seq <= seq) return points[index];
    return points[0]; // The requested scene has left the retained range.
}

function atOrBefore<T>(history: T[], seq: number, getSeq: (scene: T) => number): T | undefined {
    for (let index = history.length - 1; index >= 0; index--) if (getSeq(history[index]) <= seq) return history[index];
    return undefined;
}

export function analysisAt(cpu: TraceModel, memory: MemoryModel, files: FileModel, point: TimePoint | null) {
    if (!point || (cpu.lastSeq > 0 && point.seq >= cpu.lastSeq)) return { cpu, memory, files, memoryEvent: memory.history[memory.history.length - 1]?.event };
    const cpuScene = atOrBefore(cpu.history, point.seq, scene => scene.lastSeq);
    const memoryScene = atOrBefore(memory.history, point.seq, scene => scene.event.seq);
    const fileScene = atOrBefore(files.history, point.seq, scene => scene.seq);
    const cpuView: TraceModel = cpuScene ? { ...cpu, ...cpuScene, lastSeq: point.seq, lastTick: point.tick,
        source: point.seq >= cpu.lastSeq ? cpu.source : "active" } : emptyModel();
    const memoryView: MemoryModel = memoryScene ? { ...memory, frames: memoryScene.frames,
        pages: memoryScene.pages, swap: memoryScene.swap, status: memoryScene.status,
        source: point.seq >= cpu.lastSeq ? memory.source : "active" } : emptyMemory();
    const memoryUnavailable = memoryScene?.validUntilSeq !== undefined && point.seq >= memoryScene.validUntilSeq;
    if (memoryUnavailable) {
        memoryView.status = "incomplete";
        memoryView.frames = memoryView.frames.map(frame => ({ ...frame, state: "unknown", tid: null, page: 0 }));
        memoryView.pages = memoryView.pages.map(page => ({ ...page, state: "unknown", frame: null, slot: "unknown" }));
        memoryView.swap = [];
    }
    const fileView: FileModel = fileScene ? { ...files, ...fileScene,
        lost: fileScene.status === "incomplete" ? files.lost : 0 } : emptyFiles();
    return { cpu: cpuView, memory: memoryView, files: fileView, memoryEvent: memoryUnavailable ? undefined : memoryScene?.event };
}
