import type { TraceEvent, TraceSnapshot } from "./TraceReader";

export type MemoryCell = { pfn: number; state: "free" | "filling" | "loaded" | "unknown"; tid: number | null; page: number };
export type VirtualPage = { tid: number; page: number; state: "unloaded" | "loading" | "ram" | "swap" | "fault" | "unknown"; frame: number | null; slot: number | null | "unknown" };
export type MemoryScene = { status: MemoryModel["status"]; event: TraceEvent; frames: MemoryCell[]; swap: number[]; pages: VirtualPage[]; validUntilSeq?: number };
export type MemoryTick = { tick: string; events: TraceEvent[]; incomplete: boolean };
export type MemoryModel = {
    status: "waiting" | "ready" | "incomplete" | "unsupported" | "error";
    source: TraceSnapshot["status"]; frames: MemoryCell[]; swap: number[];
    pages: VirtualPage[]; history: MemoryScene[]; tickEvents: MemoryTick[]; retiredEventTick: string | null; lost: number; discarded: number;
};
export const emptyMemory = (): MemoryModel => ({ status: "waiting", source: "waiting", frames: [], swap: [], pages: [], history: [], tickEvents: [], retiredEventTick: null, lost: 0, discarded: 0 });

export class MemoryState {
    private model = emptyMemory();
    private first = 0;
    private lastSeq = 0;
    private initialized = false;
    private eventCount = 0;
    private swap = new Set<number>();
    private pages = new Map<string, VirtualPage>();

    private trimHistory() {
        if (this.model.history.length <= 1024) return;
        // Preserve the time span by merging older observations within one tick.
        const repeated = this.model.history.findIndex((scene, index, history) =>
            index + 1 < history.length && scene.event.ticks === history[index + 1].event.ticks);
        const index = repeated < 0 ? 0 : repeated;
        if (index > 0) {
            const previous = this.model.history[index - 1];
            // The predecessor cannot describe points at/after a discarded change.
            // Replace it so already-returned historical views remain immutable.
            this.model.history[index - 1] = { ...previous, validUntilSeq:
                Math.min(previous.validUntilSeq ?? Infinity, this.model.history[index].event.seq) };
        }
        this.model.history.splice(index, 1);
        this.model.discarded++;
    }

    consume(snapshot: TraceSnapshot): MemoryModel {
        // Still advance the global sequence cursor for unrelated CPU/file events.
        const changed = snapshot.batch.some((event, index, batch) =>
            event.seq !== (index ? batch[index - 1].seq : this.lastSeq) + 1
            || (event.kind >= 10 && event.kind <= 20));
        if (!changed && snapshot.status === this.model.source && snapshot.lost === this.model.lost) {
            this.lastSeq = snapshot.batch.at(-1)?.seq ?? this.lastSeq;
            return this.model;
        }
        this.model = { ...this.model, source: snapshot.status, history: [...this.model.history],
            tickEvents: this.model.tickEvents.map((tick, index, ticks) => index === ticks.length - 1
                ? { ...tick, events: [...tick.events] } : tick) };
        const invalidate = () => {
            this.model.status = "incomplete";
            this.model.frames = this.model.frames.map(cell => ({ ...cell, state: "unknown", tid: null, page: 0 }));
            this.swap.clear(); this.model.swap = [];
            for (const [key, page] of this.pages) this.pages.set(key, { ...page, state: "unknown", frame: null, slot: "unknown" });
            this.model.pages = [...this.pages.values()];
        };
        for (const event of snapshot.batch) {
            const gap = event.seq !== this.lastSeq + 1;
            if (gap) invalidate();
            this.lastSeq = event.seq;
            if (gap || (event.kind >= 10 && event.kind <= 20)) {
                let tick = this.model.tickEvents[this.model.tickEvents.length - 1];
                if (!tick || tick.tick !== event.ticks) {
                    tick = { tick: event.ticks, events: [], incomplete: false };
                    this.model.tickEvents.push(tick);
                }
                tick.incomplete ||= gap;
                if (event.kind >= 10 && event.kind <= 20) { tick.events.push(event); this.eventCount++; }
            }
            if (event.kind < 10 || event.kind > 20) {
                if (gap) {
                    this.model.history.push({ status: this.model.status, event, frames: this.model.frames,
                        swap: this.model.swap, pages: this.model.pages });
                    this.trimHistory();
                }
                continue;
            }
            if (event.kind === 10) {
                if (this.initialized) { invalidate(); continue; }
                this.first = event.value;
                this.initialized = true;
                this.model.frames = Array.from({ length: event.priority }, (_, index) => ({
                    pfn: this.first + index, state: this.model.status === "incomplete" ? "unknown" : "free", tid: null, page: 0,
                }));
                if (this.model.status !== "incomplete") this.model.status = "ready";
            } else {
                if (!this.initialized) { invalidate(); continue; }
                const index = event.value - this.first;
                if ([12, 13, 14, 15, 16, 17].includes(event.kind) && (index < 0 || index >= this.model.frames.length)) {
                    invalidate(); continue;
                }
                if ([12, 13, 14, 15].includes(event.kind)) {
                    const previous = this.model.frames[index];
                    if (this.model.status === "ready" && ((event.kind === 12 && previous.state !== "free")
                        || (event.kind === 13 && previous.state !== "filling")
                        || ([14, 15].includes(event.kind) && !["loaded", "filling"].includes(previous.state)))) invalidate();
                    const state = event.kind === 12 ? "filling" : event.kind === 13 ? "loaded" : "free";
                    const frames = [...this.model.frames];
                    frames[index] = { pfn: event.value, state, tid: state === "free" ? null : event.tid, page: state === "free" ? 0 : event.state };
                    this.model.frames = frames;
                }
                let swapChanged = false;
                if (event.kind === 16) {
                    if (this.swap.size >= 1024 && !this.swap.has(event.priority)) invalidate();
                    swapChanged = !this.swap.has(event.priority);
                    this.swap.add(event.priority);
                }
                if (event.kind === 17 || event.kind === 18) swapChanged = this.swap.delete(event.priority);
                if (swapChanged) this.model.swap = [...this.swap].sort((a, b) => a - b);
            }
            const key = `${event.tid}:${event.state}`;
            const old = this.pages.get(key);
            const previousSlot = old ? old.slot : this.model.status === "incomplete" ? "unknown" : null;
            let pagesChanged = false;
            const setPage = (state: VirtualPage["state"], frame: number | null, slot: VirtualPage["slot"]) => {
                if (!old && this.pages.size >= 4096) { invalidate(); return; }
                if (old?.state === state && old.frame === frame && old.slot === slot) return;
                this.pages.set(key, { tid: event.tid, page: event.state, state, frame, slot });
                pagesChanged = true;
            };
            if (event.kind === 19) setPage("unloaded", null, null);
            if (event.kind === 20) pagesChanged = this.pages.delete(key);
            if (event.kind === 11 && old) setPage("fault", null, previousSlot);
            if (event.kind === 12) setPage("loading", event.value, previousSlot);
            if (event.kind === 13) setPage("ram", event.value, null);
            if (event.kind === 14 || event.kind === 15) {
                setPage(previousSlot === "unknown" ? "unknown" : previousSlot === null ? "unloaded" : "swap", null, previousSlot);
            }
            if (event.kind === 16) setPage("swap", null, event.priority);
            if (event.kind === 17 || event.kind === 18) {
                for (const [pageKey, page] of this.pages) if (page.slot === event.priority) {
                    pagesChanged = true;
                    this.pages.set(pageKey, { ...page, state: event.kind === 17 ? "loading" : "unloaded", frame: event.kind === 17 ? event.value : null, slot: null });
                }
            }
            if (pagesChanged) this.model.pages = [...this.pages.values()];
            this.model.history.push({ status: this.model.status, event, frames: this.model.frames, swap: this.model.swap, pages: this.model.pages });
            this.trimHistory();
        }
        // Trim once per batch instead of copying up to 65,536 events per event.
        while (this.model.tickEvents.length > 1024 || this.eventCount > 65536) {
            if (this.model.tickEvents.length === 1) {
                const tick = this.model.tickEvents[0];
                this.eventCount -= tick.events.length - 65536;
                tick.events = tick.events.slice(-65536);
                tick.incomplete = true;
                break;
            }
            const retired = this.model.tickEvents.shift()!;
            this.eventCount -= retired.events.length;
            this.model.retiredEventTick = retired.tick;
        }
        if (snapshot.lost > this.model.lost) { if (this.model.status === "ready") invalidate(); this.model.lost = snapshot.lost; }
        if (snapshot.status === "error" || snapshot.status === "unsupported") {
            invalidate(); this.model.status = snapshot.status;
        } else if (snapshot.status === "stopped") invalidate();
        else if (snapshot.status === "closed" && !this.initialized) this.model.status = "unsupported";
        return this.model;
    }
}
