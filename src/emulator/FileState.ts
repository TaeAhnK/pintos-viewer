import type { TraceSnapshot } from "./TraceReader";
export type DiskFile = { inode: number; parent: number; name: string; size: number; directory: boolean };
export type FileScene = { seq: number; tick: string; status: FileModel["status"]; files: DiskFile[]; root: number | null };
export type FileModel = { status: "waiting" | "collecting" | "ready" | "incomplete" | "unsupported" | "error";
    files: DiskFile[]; root: number | null; lost: number; history: FileScene[] };
export const emptyFiles = (): FileModel => ({ status: "waiting", files: [], root: null, lost: 0, history: [] });
export class FileState {
    private model = emptyFiles();
    private files = new Map<number, DiskFile>();
    private lastSeq = 0;
    private begun = false;
    private seen = false;
    private source: TraceSnapshot["status"] = "waiting";
    private recordScene(seq: number, tick: string) {
        this.model.history.push({ seq, tick, status: this.model.status, files: [...this.files.values()], root: this.model.root });
        if (this.model.history.length > 1024) this.model.history.shift();
    }
    consume(snapshot: TraceSnapshot): FileModel {
        const changed = snapshot.batch.some((event, index, batch) =>
            event.seq !== (index ? batch[index - 1].seq : this.lastSeq) + 1 || event.kind >= 21);
        if (!changed && snapshot.status === this.source && snapshot.lost === this.model.lost) {
            this.lastSeq = snapshot.batch.at(-1)?.seq ?? this.lastSeq;
            return this.model;
        }
        this.source = snapshot.status;
        this.model = { ...this.model, history: [...this.model.history] };
        for (const event of snapshot.batch) {
            const gap = event.seq !== this.lastSeq + 1;
            if (gap) this.model.status = "incomplete";
            this.lastSeq = event.seq;
            if (event.kind < 21) {
                if (gap) this.recordScene(event.seq, event.ticks);
                continue;
            }
            this.seen = true;
            if (event.kind === 21) {
                if (this.begun) this.model.status = "incomplete";
                else {
                    this.begun = true; this.model.root = event.value;
                    if (this.model.status !== "incomplete") this.model.status = "collecting";
                }
            } else if (event.kind === 22) {
                if (!this.begun) this.model.status = "incomplete";
                if (!this.files.has(event.value) && this.files.size >= 256) {
                    this.model.status = "incomplete"; this.files.delete(this.files.keys().next().value!);
                }
                this.files.set(event.value, { inode: event.value, parent: event.state, name: event.name,
                    size: event.priority, directory: Boolean(event.flags & 1) });
            } else if (event.kind === 23) this.files.delete(event.value);
            else if (event.kind === 24) {
                const file = this.files.get(event.value);
                if (file) this.files.set(event.value, { ...file, size: event.priority });
            } else if (event.kind === 25) {
                if (this.begun && this.model.status === "collecting") this.model.status = "ready";
                else if (!this.begun) this.model.status = "incomplete";
            } else if (event.kind === 26) this.model.status = "incomplete";
            this.recordScene(event.seq, event.ticks);
        }
        this.model.lost = Math.max(snapshot.lost, this.model.lost);
        if (snapshot.lost > 0) this.model.status = "incomplete";
        if (snapshot.status === "error" || snapshot.status === "unsupported") this.model.status = snapshot.status;
        else if (snapshot.status === "closed" && !this.seen) this.model.status = "unsupported";
        else if (snapshot.status === "closed" && this.model.status === "collecting") this.model.status = "incomplete";
        else if (snapshot.status === "stopped" && this.model.status !== "unsupported") this.model.status = "incomplete";
        this.model.files = [...this.files.values()];
        return this.model;
    }
}

export function filePath(file: DiskFile, byId: ReadonlyMap<number, DiskFile>, root: number | null): string {
    let parent = file.parent; const parts = [file.name]; const seen = new Set([file.inode]);
    while (parent !== root) {
        const directory = byId.get(parent);
        if (!directory || seen.has(parent)) return "?/" + parts.join("/");
        seen.add(parent); parts.unshift(directory.name); parent = directory.parent;
    }
    return "/" + parts.join("/");
}
