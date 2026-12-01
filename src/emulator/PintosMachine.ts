import type { V86 as V86Instance } from "../../public/vendor/v86/v86";

import { emptyTrace, parseTraceMap, TraceReader, UnsupportedTraceError, type TraceMap, type TraceSnapshot } from "./TraceReader";

declare const V86: typeof V86Instance;

export type MachineStatus = "idle" | "loading" | "running" | "pausing" | "paused"
    | "resuming" | "stopping" | "stopped" | "completed" | "error";

type MachineCallbacks = {
    onStatus: (status: MachineStatus, error?: string) => void;
    onSerial: (character: string) => void;
    onTrace: (snapshot: TraceSnapshot) => void;
    onShellReady: (ready: boolean) => void;
};

export class PintosMachine {
    status: MachineStatus = "idle";
    private emulator: V86Instance | null = null;
    private initialized = false;
    private traceClosed = false;
    private traceTerminal = false;
    private starting: Promise<void> | null = null;
    private cleanup: Promise<void> | null = null;
    private cleanupError: string | null = null;
    private disposed = false;
    private focused = false;
    private abort = new AbortController();
    private screenNodes: HTMLElement[] = [];
    private trace: TraceReader | null = null;
    private traceTimer: ReturnType<typeof setInterval> | null = null;

    private serialLine = "";
    private shellReady = false;
    private demoPending = false;
    private demoRunning = false;

    private collectTrace = () => {
        const snapshot = this.trace?.poll();
        if (snapshot) {
            this.callbacks.onTrace(snapshot);
            if (snapshot.status === "closed" || snapshot.status === "error" || snapshot.status === "unsupported") {
                this.traceTerminal = true;
                this.clearTraceTimer();
            }
            if (snapshot.status === "closed") {
                this.traceClosed = true;
                if (this.status === "running") void this.complete();
            }
        }
    };

    private startTraceTimer() {
        if (this.trace && !this.traceTerminal && !this.disposed && this.status === "running" && this.traceTimer === null) {
            this.traceTimer = setInterval(this.collectTrace, 50);
        }
    }

    private clearTraceTimer() {
        if (this.traceTimer !== null) clearInterval(this.traceTimer);
        this.traceTimer = null;
    }

    constructor(
        private screen: HTMLDivElement,
        private callbacks: MachineCallbacks,
        private image: "pintos-demo" | "pintos-shell" = "pintos-demo",
    ) {}

    private setStatus(status: MachineStatus, error?: string) {
        this.status = status;
        this.emulator?.keyboard_set_enabled(this.focused && status === "running");
        this.callbacks.onStatus(status, error);
    }

    private onSerial = (byte: number) => {
        if (this.disposed) return;
        const character = String.fromCharCode(byte);
        this.callbacks.onSerial(character);
        if (this.image !== "pintos-shell") return;
        if (character === "\n" || character === "\f") this.serialLine = "";
        else if (character === "\b") this.serialLine = this.serialLine.slice(0, -1);
        else if (character !== "\r") this.serialLine = (this.serialLine + character).slice(-80);
        // Match the interactive shell prompt; partial commands are not ready.
        this.shellReady = this.serialLine === "pintos> ";
        this.callbacks.onShellReady(this.shellReady);
        if (this.shellReady && this.demoRunning) {
            this.demoRunning = false;
            this.shellReady = false;
            this.callbacks.onShellReady(false);
            // The test button runs one workload, then shuts down the shell.
            this.emulator!.serial0_send("exit\r");
        } else if (this.shellReady && this.demoPending) this.runDemo();
    };

    runDemo(): boolean {
        if (this.image !== "pintos-shell" || this.disposed) return false;
        if (this.status === "idle" || this.status === "loading") {
            this.demoPending = true;
            return true;
        }
        if (this.status !== "running" || !this.shellReady) return false;
        this.demoPending = false;
        this.demoRunning = true;
        this.shellReady = false;
        this.callbacks.onShellReady(false);
        this.emulator!.serial0_send("demo\r");
        return true;
    }

    private async complete() {
        this.setStatus("pausing");
        this.clearTraceTimer();
        try {
            await this.emulator!.stop();
            if (!this.disposed) this.setStatus("completed");
        } catch (error) {
            if (!this.disposed) await this.fail(error);
        }
    }

    private async load(path: string): Promise<ArrayBuffer> {
        const response = await fetch(`${import.meta.env.BASE_URL}${path}`, {
            signal: this.abort.signal,
        });
        if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
        return response.arrayBuffer();
    }

    private async loadTraceMap(disk: ArrayBuffer): Promise<TraceMap | null> {
        try {
            const response = await fetch(`${import.meta.env.BASE_URL}images/${this.image}.trace.json`, {
                signal: this.abort.signal,
            });
            if (response.status === 404) throw new UnsupportedTraceError("이 이미지의 추적 주소 정보가 없습니다.");
            if (!response.ok) throw new Error(`추적 주소 정보: HTTP ${response.status}`);
            const map = parseTraceMap(await response.json());
            if (!crypto.subtle) throw new Error("이미지 해시 확인을 위해 HTTPS 또는 localhost가 필요합니다.");
            const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", disk)),
                (byte) => byte.toString(16).padStart(2, "0")).join("");
            if (hash !== map.diskSha256) throw new Error("디스크와 추적 주소 메타데이터가 다른 빌드입니다.");
            return map;
        } catch (error) {
            if (!this.disposed) this.callbacks.onTrace({ ...emptyTrace(),
                status: error instanceof UnsupportedTraceError ? "unsupported" : "error", message: String(error) });
            // Monitoring errors must not prevent an otherwise valid disk from booting.
            return null;
        }
    }

    start(): Promise<void> {
        if (this.status !== "idle" || this.disposed) return Promise.resolve();
        this.starting = this.boot();
        return this.starting;
    }

    private async boot(): Promise<void> {
        this.setStatus("loading");
        try {
            // Own the fetches so HTTP errors and loading cancellation are observable.
            const [bios, vgaBios, disk, wasm] = await Promise.all([
                this.load("vendor/v86/seabios.bin"),
                this.load("vendor/v86/vgabios.bin"),
                this.load(`images/${this.image}.dsk`),
                this.load("vendor/v86/v86.wasm"),
            ]);
            const bytes = new Uint8Array(disk);
            if (bytes.length < 512 || bytes.length % 512 !== 0
                || bytes[510] !== 0x55 || bytes[511] !== 0xaa) {
                throw new Error("부팅 디스크의 크기 또는 MBR 서명이 올바르지 않습니다.");
            }
            const traceMap = await this.loadTraceMap(disk);
            let module: WebAssembly.Module;
            try {
                module = await WebAssembly.compile(wasm);
            } catch {
                module = await WebAssembly.compile(await this.load("vendor/v86/v86-fallback.wasm"));
            }
            if (this.disposed) return;

            const text = document.createElement("div");
            const canvas = document.createElement("canvas");
            canvas.style.display = "none";
            this.screenNodes = [text, canvas];
            this.screen.replaceChildren(...this.screenNodes);

            let resolveReady!: () => void;
            let rejectReady!: (error: unknown) => void;
            const ready = new Promise<void>((resolve, reject) => {
                resolveReady = resolve;
                rejectReady = reject;
            });
            const onAbort = () => rejectReady(this.abort.signal.reason);
            this.abort.signal.addEventListener("abort", onAbort, { once: true });
            const timeout = setTimeout(() => rejectReady(new Error("에뮬레이터 초기화 시간이 초과되었습니다.")), 30000);
            try {
                const emulator = new V86({
                    wasm_fn: async (imports) => {
                        try {
                            const instance = await WebAssembly.instantiate(module, imports);
                            if (!this.disposed) return instance.exports;
                        } catch (error) {
                            rejectReady(error);
                        }
                        // v86 does not catch a rejected wasm_fn promise. Stop its
                        // initialization chain; the owned ready promise reports failure.
                        return new Promise<WebAssembly.Exports>(() => {});
                    },
                    bios: { buffer: bios },
                    vga_bios: { buffer: vgaBios },
                    hda: { buffer: disk },
                    memory_size: 4 * 1024 * 1024,
                    vga_memory_size: 2 * 1024 * 1024,
                    screen_container: this.screen,
                    disable_speaker: true,
                    disable_mouse: true,
                    autostart: false,
                });
                this.emulator = emulator;
                const onReady = () => {
                    emulator.remove_listener("emulator-ready", onReady);
                    if (this.disposed) {
                        void emulator.destroy().catch(console.error);
                        return;
                    }
                    this.initialized = true;
                    resolveReady();
                };
                emulator.add_listener("emulator-ready", onReady);
                emulator.add_listener("serial0-output-byte", this.onSerial);
                await ready;
                if (this.disposed) return;
                emulator.keyboard_set_enabled(false);
            } finally {
                clearTimeout(timeout);
                this.abort.signal.removeEventListener("abort", onAbort);
            }
            const emulator = this.emulator!;
            if (traceMap) {
                this.trace = new TraceReader(traceMap, (address, size) => emulator.read_memory(address, size));
            }
            await emulator.run();
            if (!this.disposed) {
                this.setStatus("running");
                this.startTraceTimer();
                if (this.shellReady && this.demoPending) this.runDemo();
            }
        } catch (error) {
            if (!this.disposed) await this.fail(error);
        }
    }

    async pause(): Promise<void> {
        if (this.status !== "running" || this.disposed) return;
        this.setStatus("pausing");
        this.clearTraceTimer();
        try {
            await this.emulator!.stop();
            this.collectTrace();
            if (!this.disposed) this.setStatus(this.traceClosed ? "completed" : "paused");
        } catch (error) {
            if (!this.disposed) await this.fail(error);
        }
    }

    async resume(): Promise<void> {
        if (this.status !== "paused" || this.disposed) return;
        this.setStatus("resuming");
        try {
            await this.emulator!.run();
            if (!this.disposed) {
                this.setStatus("running");
                this.startTraceTimer();
            }
        } catch (error) {
            if (!this.disposed) await this.fail(error);
        }
    }

    setInputEnabled(enabled: boolean) {
        this.focused = enabled;
        this.emulator?.keyboard_set_enabled(enabled && this.status === "running" && !this.disposed);
    }

    async stop(): Promise<void> {
        if (this.disposed) return;
        this.setStatus("stopping");
        try {
            await this.destroy();
            this.setStatus(this.cleanupError ? "error" : "stopped", this.cleanupError ?? undefined);
        } catch (error) {
            this.setStatus("error", String(error));
        }
    }

    private async fail(error: unknown) {
        this.disposed = true;
        this.abort.abort();
        await this.release();
        this.setStatus("error", this.cleanupError ? `${error}; 자원 해제: ${this.cleanupError}` : String(error));
    }

    async destroy(): Promise<void> {
        this.disposed = true;
        this.abort.abort();
        this.clearTraceTimer();
        this.emulator?.keyboard_set_enabled(false);
        await this.starting;
        try {
            if (this.initialized && this.emulator) await this.emulator.stop();
            // Freeze the CPU before the final read so it cannot publish later events.
            this.collectTrace();
            if (this.trace) this.callbacks.onTrace(this.trace.finish());
        } finally {
            await this.release();
        }
    }

    private release(): Promise<void> {
        this.cleanup ??= (async () => {
            this.clearTraceTimer();
            this.trace = null;
            const emulator = this.emulator;
            try {
                if (emulator) {
                    try {
                        emulator.remove_listener("serial0-output-byte", this.onSerial);
                    } finally {
                        if (this.initialized) await emulator.destroy();
                    }
                }
            } catch (error) {
                // Keep cleanup idempotent and let the caller report the failure.
                this.cleanupError = String(error);
            } finally {
                for (const node of this.screenNodes) node.remove();
                this.screenNodes = [];
                this.emulator = null;
                this.initialized = false;
            }
        })();
        return this.cleanup;
    }
}
