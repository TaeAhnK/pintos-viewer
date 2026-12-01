import type { TraceEvent, TraceSnapshot } from "./TraceReader";

export type ThreadObservation = TraceEvent & { knownState: number | null };
export type CpuSegment = { tid: number; startTick: string; startSeq: number;
    endTick: string | null; endSeq: number | null; observedThroughTick?: string };
export type ThreadScene = { integrity: TraceModel["integrity"]; reason: string;
    threads: ThreadObservation[]; currentTid: number | null; openSegment: CpuSegment | null;
    segments: CpuSegment[]; lastSeq: number; lastTick: string | null };
export type TraceModel = {
    integrity: "waiting" | "initializing" | "valid" | "incomplete" | "unsupported" | "error";
    source: TraceSnapshot["status"];
    reason: string;
    threads: ThreadObservation[];
    currentTid: number | null;
    openSegment: CpuSegment | null;
    segments: CpuSegment[];
    lastSeq: number;
    lastTick: string | null;
    lost: number;
    discardedSegments: number;
    discardedThreads: number;
    history: ThreadScene[];
};

export const emptyModel = (): TraceModel => ({
    integrity: "waiting", source: "waiting", reason: "초기 목록을 기다립니다.", threads: [],
    currentTid: null, openSegment: null, segments: [], lastSeq: 0, lastTick: null,
    lost: 0, discardedSegments: 0, discardedThreads: 0, history: [],
});

// One instance per emulator run. All time values stay as decimal strings;
// BigInt is used for comparisons, never host time or floating-point durations.
export class TraceState {
    private model = emptyModel();
    private threads = new Map<number, ThreadObservation>();
    private initial: { count: number; owner: number; tick: string;
        threads: Map<number, ThreadObservation> } | null = null;
    private ended = false;
    private lastObservedTick: string | null = null;

    private closeSegment(event?: TraceEvent) {
        const open = this.model.openSegment;
        if (!open) return;
        this.model.segments = [...this.model.segments, { ...open,
            endTick: event?.ticks ?? null, endSeq: event?.seq ?? null,
            ...(!event ? { observedThroughTick: this.model.integrity === "valid"
                ? this.lastObservedTick ?? open.startTick : open.startTick } : {}) }];
        if (this.model.segments.length > 1024) {
            this.model.segments.shift();
            this.model.discardedSegments++;
        }
        this.model.openSegment = null;
    }

    private incomplete(reason: string) {
        this.closeSegment();
        this.model.currentTid = null;
        this.initial = null;
        for (const [tid, thread] of this.threads) this.threads.set(tid, { ...thread, knownState: null });
        this.model.integrity = "incomplete";
        this.model.reason = reason;
    }

    private observe(event: TraceEvent) {
        if (!this.threads.has(event.tid) && this.threads.size === 256) {
            const retired = [...this.threads.values()].find(t => t.knownState === 3);
            const victim = retired ?? this.threads.values().next().value!;
            this.threads.delete(victim.tid);
            this.model.discardedThreads++;
            if (!retired) this.incomplete("스레드 보관 상한에 도달해 전체 상태를 유지할 수 없습니다.");
        }
        this.threads.set(event.tid, { ...event, knownState: event.state });
    }

    private open(event: TraceEvent, tid: number) {
        this.model.currentTid = tid;
        this.model.openSegment = { tid, startTick: event.ticks, startSeq: event.seq, endTick: null, endSeq: null };
    }

    private apply(event: TraceEvent) {
        if (this.ended) throw new Error("추적 종료 이후 사건을 받았습니다.");
        if (event.kind === 2) {
            if (this.model.lastSeq !== 1 || event.value < 1 || event.value > 256) {
                this.incomplete("초기 목록의 위치 또는 개수가 올바르지 않습니다.");
                return;
            }
            this.initial = { count: event.value, owner: event.tid, tick: event.ticks, threads: new Map() };
            if (this.model.integrity !== "incomplete") {
                this.model.integrity = "initializing";
                this.model.reason = "초기 목록의 끝 표시를 기다립니다.";
            }
            return;
        }
        if (this.initial) {
            const initial = this.initial;
            if (event.kind === 3 && event.ticks === initial.tick && !initial.threads.has(event.tid)) {
                initial.threads.set(event.tid, { ...event, knownState: event.state });
                if (initial.threads.size > initial.count) this.incomplete("초기 목록 개수가 일치하지 않습니다.");
                return;
            }
            const running = [...initial.threads.values()].filter(t => t.state === 0);
            if (event.kind === 4 && event.value === initial.count && initial.threads.size === initial.count
                && running.length === 1 && running[0].tid === initial.owner && event.tid === initial.owner
                && event.ticks === initial.tick && this.model.integrity !== "incomplete") {
                this.threads = initial.threads;
                this.initial = null;
                this.model.integrity = "valid";
                this.model.reason = "초기 목록 이후 연속된 기록을 복원했습니다.";
                this.open(event, running[0].tid);
                return;
            }
            this.incomplete("초기 목록이 완성되지 않았거나 내용이 일치하지 않습니다.");
        }
        if (event.kind === 3 || event.kind === 4) {
            this.incomplete("초기 목록의 시작을 확인하지 못했습니다.");
            if (event.kind === 3) this.observe(event);
            return;
        }
        if (this.model.integrity === "waiting") this.incomplete("초기 목록 없이 사건을 받았습니다.");
        const known = this.threads.get(event.tid);
        const strict = this.model.integrity === "valid";
        if (event.kind === 5) {
            if (strict && known) this.incomplete("이미 존재하는 스레드의 생성 사건입니다.");
            this.observe(event);
        } else if (event.kind === 6 || event.kind === 8) {
            const old = known?.knownState;
            const validTransition = event.state === 1 ? old === 0 || old === 2
                : event.state === 0 ? (old === 1 || old === 2) && this.model.currentTid === event.tid
                : old === 0 && this.model.currentTid === event.tid;
            if (strict && !validTransition) this.incomplete("스레드 상태 변화가 이전 관측과 일치하지 않습니다.");
            this.observe(event);
        } else if (event.kind === 7) {
            const outgoing = this.threads.get(event.value);
            if (strict && (this.model.currentTid !== event.value || event.tid === event.value
                || !outgoing || outgoing.knownState === 0 || !known
                || !(known.knownState === 1 || (known.knownState === 2 && (event.flags & 1))))) {
                this.incomplete("CPU 전환이 이전 관측과 일치하지 않습니다.");
            }
            this.closeSegment(event);
            this.observe(event);
            this.open(event, event.tid);
        } else if (event.kind === 9) {
            if (strict && this.model.currentTid !== event.tid) this.incomplete("추적 종료의 CPU 실행자가 일치하지 않습니다.");
            this.closeSegment(event);
            this.ended = true;
        }
    }

    consume(snapshot: TraceSnapshot): TraceModel {
        this.model = { ...this.model, source: snapshot.status, history: [...this.model.history] };
        if (this.model.integrity === "error" || this.model.integrity === "unsupported") return this.model;
        try {
            for (const event of snapshot.batch) {
                const previousIntegrity: TraceModel["integrity"] = this.model.integrity;
                if (event.seq <= this.model.lastSeq) throw new Error("중복 또는 역행한 사건 순번입니다.");
                const gap = event.seq !== this.model.lastSeq + 1;
                if (gap) {
                    this.model.lost += event.seq - this.model.lastSeq - 1;
                    this.incomplete("기록 유실 이후 전체 상태를 확정할 수 없습니다. 새 실행이 필요합니다.");
                }
                if (this.model.lastTick !== null && BigInt(event.ticks) < BigInt(this.model.lastTick)) {
                    throw new Error("게스트 시간이 역행했습니다.");
                }
                this.model.lastSeq = event.seq;
                this.model.lastTick = event.ticks;
                this.apply(event);
                if (this.model.integrity === "valid") this.lastObservedTick = event.ticks;
                if (event.kind <= 9 || gap || this.model.integrity !== previousIntegrity) {
                    this.model.history.push({ integrity: this.model.integrity, reason: this.model.reason,
                        threads: [...this.threads.values()], currentTid: this.model.currentTid,
                        openSegment: this.model.openSegment, segments: this.model.segments,
                        lastSeq: this.model.lastSeq, lastTick: this.model.lastTick });
                    if (this.model.history.length > 1024) this.model.history.shift();
                }
            }
            this.model.lost = Math.max(this.model.lost, snapshot.lost);
            if (snapshot.lost > 0 && this.model.integrity === "valid") this.incomplete("기록이 유실되어 상태가 불완전합니다.");
            if (snapshot.status === "unsupported" || snapshot.status === "error") {
                this.incomplete(snapshot.message ?? "모니터링 정보를 해석할 수 없습니다.");
                this.model.integrity = snapshot.status;
            } else if (snapshot.status === "stopped" && !this.ended) {
                this.incomplete(this.initial ? "초기 목록을 다 받기 전에 수집이 끝났습니다." : "추적 종료 사건 없이 수집이 끝났습니다.");
            } else if (snapshot.status === "closed" && !this.ended) {
                this.incomplete("추적 종료 사건을 받지 못했습니다.");
            }
        } catch (error) {
            this.incomplete(String(error));
            this.model.integrity = "error";
        }
        // Returned objects are snapshots: subsequent polls never mutate a React view.
        this.model = { ...this.model, threads: [...this.threads.values()], segments: [...this.model.segments] };
        return this.model;
    }
}
