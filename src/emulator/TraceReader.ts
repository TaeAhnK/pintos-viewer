export type TraceEvent = {
    seq: number;
    kind: number;
    ticks: string;
    tid: number;
    value: number;
    state: number;
    priority: number;
    nice: number;
    flags: number;
    vruntime: string;
    name: string;
};

export type TraceSnapshot = {
    status: "waiting" | "active" | "closed" | "stopped" | "unsupported" | "error";
    published: number;
    lost: number;
    tickHz: number;
    scheduler: number;
    events: TraceEvent[];
    batch: TraceEvent[];
    message?: string;
};

export const emptyTrace = (): TraceSnapshot => ({
    status: "waiting", published: 0, lost: 0, tickHz: 0, scheduler: 0, events: [], batch: [],
});

export class UnsupportedTraceError extends Error {}

// The paired image's JSON gives the physical address; never guess a kernel address.
export type TraceMap = { version: number; physicalAddress: number; byteLength: number; diskSha256: string };

export function parseTraceMap(value: unknown): TraceMap {
    const map = value as Partial<TraceMap> | null;
    if (map && typeof map.version === "number" && map.version !== 2) {
        throw new UnsupportedTraceError(`지원하지 않는 추적 버전: ${map.version}`);
    }
    if (!map || map.version !== 2 || !Number.isInteger(map.physicalAddress)
        || map.physicalAddress! < 0 || ![16424, 131112].includes(map.byteLength!)
        || map.physicalAddress! + map.byteLength! > 4 * 1024 * 1024
        || typeof map.diskSha256 !== "string" || !/^[a-f0-9]{64}$/.test(map.diskSha256)) {
        throw new Error("추적 주소 메타데이터 형식이 올바르지 않습니다.");
    }
    return map as TraceMap;
}

export class TraceReader {
    private snapshot = emptyTrace();
    private capacity: number;

    constructor(private map: TraceMap, private read: (address: number, size: number) => Uint8Array) {
        this.capacity = (map.byteLength - 40) / 64;
    }

    finish(): TraceSnapshot {
        this.snapshot = { ...this.snapshot, batch: [] };
        if (this.snapshot.status === "waiting") {
            this.snapshot = { ...this.snapshot, status: "unsupported",
                message: "수집 종료까지 추적 시작 정보를 받지 못했습니다." };
        }
        if (this.snapshot.status !== "closed" && this.snapshot.status !== "error" && this.snapshot.status !== "unsupported") {
            this.snapshot = { ...this.snapshot, status: "stopped",
                message: "수집을 종료했습니다. 커널의 추적 완료는 확인되지 않았습니다." };
        }
        return this.snapshot;
    }

    // Synchronous read + copy: no await between header and records. The pinned
    // v86 CPU and collector run on the same JS thread, not shared worker memory.
    poll(): TraceSnapshot | null {
        if (this.snapshot.status === "error" || this.snapshot.status === "closed" || this.snapshot.status === "stopped" || this.snapshot.status === "unsupported") return null;
        try {
            const bytes = this.read(this.map.physicalAddress, this.map.byteLength).slice();
            if (bytes.byteLength !== this.map.byteLength) throw new Error("추적 메모리 길이 불일치");
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const u32 = (offset: number) => view.getUint32(offset, true);
            // Before Pintos initializes BSS, BIOS memory here need not be zero.
            if (u32(0) !== 0x43525450 && this.snapshot.status === "waiting") return null;
            if (u32(0) === 0x43525450 && u32(4) !== 2) {
                throw new UnsupportedTraceError(`지원하지 않는 추적 버전: ${u32(4)}`);
            }
            if (u32(0) !== 0x43525450 || u32(4) !== 2 || u32(8) !== 40
                || u32(12) !== 64 || u32(16) !== this.capacity || u32(28) !== 100
                || (u32(32) & 511) !== 511 || (u32(32) & ~67108863) !== 0 || (u32(36) & ~7) !== 0 || u32(24) > 2) {
                throw new Error("지원하지 않는 추적 헤더");
            }
            const published = u32(20);
            const closed = u32(24);
            if (published < this.snapshot.published) throw new Error("추적 순번이 역행했습니다. 새 실행이 필요합니다.");
            if (published === this.snapshot.published && !closed && this.snapshot.status === "active") return null;
            const first = Math.max(this.snapshot.published + 1, published - this.capacity + 1);
            const lost = this.snapshot.lost + Math.max(0, first - this.snapshot.published - 1);
            const batch: TraceEvent[] = [];
            for (let seq = first; seq <= published; seq++) {
                const offset = 40 + ((seq - 1) % this.capacity) * 64;
                // v86 may yield to the host midway through a guest instruction
                // chunk, even with guest interrupts off. A writer can have begun
                // overwriting the oldest slot without publishing the new seq yet.
                if (seq === first && seq === published - this.capacity + 1 && u32(offset) === published + 1) return null;
                if (u32(offset) !== seq || u32(offset + 4) < 1 || u32(offset + 4) > 26) {
                    throw new Error("추적 기록의 순번 또는 사건 종류 불일치");
                }
                const ticks = view.getBigInt64(offset + 8, true);
                const tid = view.getInt32(offset + 16, true);
                if (ticks < 0n || tid <= 0) throw new Error("추적 사건의 시간 또는 스레드 ID 오류");
                const kind = u32(offset + 4);
                const state = u32(offset + 24);
                const priority = view.getInt32(offset + 28, true);
                const nice = view.getInt32(offset + 32, true);
                const flags = u32(offset + 36);
                const vmEvent = kind >= 10 && kind <= 20;
                const fileEvent = kind >= 21;
                if ((u32(32) & (1 << (kind - 1))) === 0) throw new Error("지원 비트 없는 사건");
                if (vmEvent) {
                    const frame = u32(offset + 20);
                    if ((state % 4096 !== 0) || priority < 0 || flags !== 0 || nice !== 0
                        || (kind === 10 && (frame >= 1024 || priority < 1 || frame + priority > 1024))
                        || ([11, 18, 19, 20].includes(kind) ? frame !== 0xffffffff : kind !== 10 && frame >= 1024)
                        || (kind === 11 && priority > 7) || (kind === 13 && priority > 2)) {
                        throw new Error("VM 추적 필드 오류");
                    }
                }
                const threadEvent = [3, 5, 6, 7, 8].includes(kind);
                if ((threadEvent && (state > 3 || priority < 0 || priority > 63 || nice < -20 || nice > 20))
                    || (!threadEvent && !vmEvent && !fileEvent && state !== 0xffffffff) || (flags & ~1) !== 0
                    || (kind === 5 && state !== 2) || (kind === 7 && (state !== 0 || u32(offset + 20) === 0))
                    || (kind === 6 && state === 3) || (kind === 8 && state !== 3)) {
                    throw new Error("스레드 추적 필드 오류");
                }
                const nameBytes = bytes.subarray(offset + 48, offset + 64);
                if (nameBytes[15] !== 0) throw new Error("스레드 이름 종료 문자 오류");
                const end = nameBytes.indexOf(0);
                if (fileEvent && (priority < 0 || nice !== 0
                    || ([21, 22, 23, 25].includes(kind) && u32(offset + 20) === 0)
                    || ([22, 23].includes(kind) && (state === 0 || end < 1 || end > 14)))) {
                    throw new Error("파일 추적 필드 오류");
                }
                batch.push({ seq, kind, ticks: ticks.toString(), tid, value: u32(offset + 20),
                    state, priority, nice, flags, vruntime: view.getBigUint64(offset + 40, true).toString(),
                    name: new TextDecoder().decode(nameBytes.subarray(0, end)),
                });
            }
            this.snapshot = {
                status: closed === 2 ? "error" : closed ? "closed" : "active",
                published, lost, tickHz: u32(28), scheduler: u32(36), events: [...this.snapshot.events, ...batch].slice(-64), batch,
                message: closed === 2 ? "32비트 순번 한도에 도달해 기록을 중단했습니다." : undefined,
            };
        } catch (error) {
            this.snapshot = { ...this.snapshot, batch: [], status: error instanceof UnsupportedTraceError ? "unsupported" : "error", message: String(error) };
        }
        return this.snapshot;
    }
}

const kindNames: Record<number, string> = {
    1: "boot-complete", 2: "snapshot-begin", 3: "thread-snapshot", 4: "snapshot-end",
    5: "thread-create", 6: "thread-state", 7: "thread-switch", 8: "thread-exit", 9: "trace-end",
    10: "vm-begin", 11: "page-fault", 12: "frame-alloc", 13: "page-load", 14: "frame-free",
    15: "page-evict", 16: "swap-out", 17: "swap-in", 18: "swap-free", 19: "page-register", 20: "page-remove",
    21: "fs-begin", 22: "file-add", 23: "file-remove", 24: "file-size", 25: "fs-end", 26: "fs-partial",
};

export function describeTraceEvent(event: TraceEvent): string {
    let text = `#${event.seq} tick=${event.ticks} ${kindNames[event.kind]} tid=${event.tid}`;
    if ([3, 5, 6, 7, 8].includes(event.kind)) {
        text += ` name=${event.name} state=${["running", "ready", "blocked", "dying"][event.state]}`;
        text += ` priority=${event.priority} nice=${event.nice} vruntime=${event.vruntime}`;
        if (event.flags & 1) text += " idle";
    }
    if (event.kind === 7) text += ` from=${event.value}`;
    if (event.kind === 2 || event.kind === 4) text += ` count=${event.value}`;
    if (event.kind >= 10 && event.kind <= 20) text += ` frame=${event.value} page=0x${event.state.toString(16)} aux=${event.priority}`;
    if (event.kind >= 21) text += ` inode=${event.value} parent=${event.state} size=${event.priority} name=${event.name}`;
    return text;
}
