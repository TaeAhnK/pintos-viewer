#!/usr/bin/env python3
"""Build the sibling Pintos repo and publish a matched demo disk + trace map.
Run in WSL: python3 scripts/prepare-image.py
"""
import argparse
import hashlib
import json
import os
import re
import select
import time
from pathlib import Path
import shutil
import subprocess
import tempfile
import tarfile

viewer = Path(__file__).resolve().parents[1]
pintos = viewer.parent / "pintos"
parser = argparse.ArgumentParser()
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--vm", action="store_true")
mode.add_argument("--demo", action="store_true")
mode.add_argument("--shell", action="store_true")
args = parser.parse_args()
vm = args.vm or args.demo or args.shell
project = "vm" if vm else "threads"
test = "shell" if args.shell else "demo" if args.demo else "page-linear" if args.vm else "alarm-zero"
name = "pintos-" + test
build = pintos / "src" / project / "build"
subprocess.run(["make", "-C", str(pintos / "src" / project)], check=True)
programs = {}
if vm:
    targets = ["tests/vm/page-parallel", "tests/vm/child-linear"] if args.demo or args.shell else ["tests/vm/page-linear"]
    subprocess.run(["make", *targets], cwd=build, check=True)
    if args.demo or args.shell:
        programs = {"demo": build / "tests/vm/page-parallel", "child-linear": build / "tests/vm/child-linear"}
    else:
        programs = {test: build / "tests/vm/page-linear"}
if args.shell:
    examples = pintos / "src/examples"
    subprocess.run(["make", "shell", "ls", "echo", "cat", "pwd", "demo"], cwd=examples, check=True)
    programs.update({command: examples / command for command in ["shell", "ls", "echo", "cat", "pwd", "demo"]})
symbols = subprocess.check_output(["nm", "-S", str(build / "kernel.o")], text=True)
entries = [line.split() for line in symbols.splitlines()]
entry = next(fields for fields in entries if len(fields) == 4 and fields[3] == "pintos_trace_buffer")
address = int(entry[0], 16) - 0xc0000000
size = int(entry[1], 16)
assert size == 40 + (2048 if vm else 256) * 64 and 0 <= address < 4 * 1024 * 1024 - size
output = viewer / "public/images"
output.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix="pintos-trace-") as temporary:
    disk = Path(temporary) / "demo.dsk"
    if vm:
        archive = Path(temporary) / "program.tar"
        with tarfile.open(archive, "w", format=tarfile.USTAR_FORMAT) as tar:
            for command, binary in programs.items():
                tar.add(binary, arcname=command)
        subprocess.run([str(pintos / "src/utils/pintos-mkdisk"), "--format=partitioned", "--kernel=kernel.bin",
                        "--loader=loader.bin", "--filesys-size=2", "--swap-size=" + ("8" if args.demo or args.shell else "4"),
                        "--scratch=" + str(archive), str(disk), "--", "-q", "-trace",
                        *(["-ul=256"] if args.demo or args.shell else []),
                        *(["-terminal"] if args.shell else []), "-f", "extract", "run",
                        "shell --terminal" if args.shell else test],
                       cwd=build, check=True)
        qemu = ["qemu-system-i386", "-device", "isa-debug-exit", "-snapshot",
                "-drive", "file=" + str(disk) + ",format=raw", "-m", "4", "-net", "none",
                "-nographic", "-monitor", "null"]
        if args.shell:
            # Wait for real shell prompts; queued boot-time serial bytes can be lost.
            commands = iter([b"help\r", b"demo\r", b"demo\r", b"ls\r", b"echo hello\r", b"pwd\r",
                             b"cat missing\r", b"missing\r", b"exit\r"])
            transcript = bytearray()
            line = bytearray()
            deadline = time.monotonic() + 120
            with subprocess.Popen(qemu, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT) as process:
                try:
                    while process.poll() is None:
                        if time.monotonic() > deadline:
                            raise TimeoutError("Shell demo did not finish")
                        if not select.select([process.stdout], [], [], 1)[0]:
                            continue
                        chunk = os.read(process.stdout.fileno(), 4096)
                        transcript.extend(chunk)
                        for byte in chunk:
                            if byte in (10, 12):
                                line.clear()
                            elif byte != 13:
                                line.append(byte)
                            if line == b"pintos> ":
                                process.stdin.write(next(commands))
                                process.stdin.flush()
                    transcript.extend(process.stdout.read())
                    result = subprocess.CompletedProcess(qemu, process.returncode, transcript.decode(errors="replace"))
                except BaseException:
                    process.kill()
                    process.wait()
                    print(transcript.decode(errors="replace"))
                    raise
        else:
            result = subprocess.run(qemu, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, timeout=120)
        if result.returncode != 99:
            raise RuntimeError(result.stdout)
        (build / ("proj7-" + test + "-image.output")).write_text(result.stdout, encoding="utf-8")
    else:
        result = subprocess.run([str(pintos / "src/utils/pintos"), "--qemu", "--no-vga", "-m", "4",
                                 "-T", "30", "--make-disk=" + str(disk), "--", "-q", "-trace", "run", test],
                                cwd=build, check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    print(result.stdout)
    marker = "Memory check passed." if args.shell else f"({test}) end"
    expected_runs = 2 if args.shell else 1
    if (result.stdout.count(marker) != expected_runs or "PANIC" in result.stdout
            or "FAILED" in result.stdout or ": exit(-1)" in result.stdout
            or "Memory check failed." in result.stdout
            or (args.demo and result.stdout.count("child-linear: exit(66)") != 4 * expected_runs)):
        raise RuntimeError("Demo did not complete; previous assets were preserved.")
    if args.shell:
        required = ["pintos> help\nhelp                 Show available commands\n",
                    "demo                 Run the CPU and memory demo",
                    "ls [-l] [path]       List files", "pwd                  Print current directory",
                    "echo [text...]       Print text", "cat <file...>        Print file contents",
                    "cd <directory>       Change directory", "exit                 Exit the shell",
                    "pintos> echo hello\nhello\n", "pintos> pwd\n/\n",
                    "missing: open failed", "missing: command could not be started"]
        forbidden = ["Shell starting", "Shell exiting", ": exit(", "exit code ",
                     "(demo) begin", "(demo) end", "Thread:", "Exception:"]
        if any(text not in result.stdout for text in required) or any(text in result.stdout for text in forbidden):
            raise RuntimeError("Interactive output did not match expected command results.")
    if args.demo:
        swap = re.search(r"\(swap\): (\d+) reads, (\d+) writes", result.stdout)
        if not swap or min(map(int, swap.groups())) == 0:
            raise RuntimeError("Demo completed without both swap-out and swap-in; previous assets were preserved.")
    metadata = {"version": 2, "physicalAddress": address, "byteLength": size,
                "diskSha256": hashlib.sha256(disk.read_bytes()).hexdigest()}
    shutil.copyfile(disk, output / (name + ".dsk"))
    (output / (name + ".trace.json")).write_text(
        json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
print("Published disk and matching trace metadata:", metadata)
