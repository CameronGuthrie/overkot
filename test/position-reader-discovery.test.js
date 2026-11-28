'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
// Drive the same pass used by the helper with synthetic work and a tiny
// budget. No game process, process memory, or wall-clock timeout is needed.
const harness = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO.MemoryMappedFiles;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;

internal static partial class PlayerPositionReader {
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr VirtualAlloc(IntPtr address, UIntPtr size, uint type, uint protection);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool VirtualFree(IntPtr address, UIntPtr size, uint type);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool VirtualProtect(IntPtr address, UIntPtr size, uint protection, out uint previous);
    static void Check(bool value, string message) { if (!value) throw new Exception(message); }
    static void TestDeviceMemory() {
        foreach (uint kind in new uint[]{ 0x20000, 0x40000 })
        foreach (uint writable in new uint[]{ 4, 8, 0x40, 0x80 }) {
            var region = new MemoryRegion { State = 0x1000, Type = kind, Protection = writable };
            Check(ClassifyHeap(region) == HeapRegionKind.Eligible, "ordinary private or mapped heap");
            foreach (uint modifier in new uint[]{ 0x200, 0x400 }) {
                region.Protection = writable | modifier; region.AllocationProtection = writable;
                Check(ClassifyHeap(region) == HeapRegionKind.Device, "current cache policy");
                region.Protection = writable; region.AllocationProtection = writable | modifier;
                Check(ClassifyHeap(region) == HeapRegionKind.Device, "initial cache policy");
            }
        }
        var guarded = new MemoryRegion { State = 0x1000, Type = 0x20000, Protection = 0x304 };
        Check(ClassifyHeap(guarded) == HeapRegionKind.Other, "guarded pages are not counted as skipped device bytes");
        using (var process = Process.GetCurrentProcess())
        using (var reader = new Reader(process)) {
            MethodInfo inspect = typeof(Reader).GetMethod("InspectChunk", BindingFlags.Instance | BindingFlags.NonPublic);
            MethodInfo readable = typeof(Reader).GetMethod("DynamicReadable", BindingFlags.Instance | BindingFlags.NonPublic);
            var pass = new DiscoveryPass(new List<Region>());
            for (int i = 0; i < 17; i++) pass.Add(i + 1); // InspectChunk still reads eligible pages but skips object decoding.
            foreach (uint protection in new uint[]{ 4, 0x204, 0x404 }) {
                const int length = 65536;
                IntPtr memory = VirtualAlloc(IntPtr.Zero, new UIntPtr(length), 0x3000, protection);
                if (memory == IntPtr.Zero) {
                    int error = Marshal.GetLastWin32Error();
                    if (protection != 4 && (error == 50 || error == 87)) {
                        Console.Error.WriteLine("Host does not support the cache-modified allocation: " + protection);
                        continue;
                    }
                    throw new Exception("fixture allocation failed: " + error);
                }
                try {
                    long address = memory.ToInt64();
                    var plan = (DiscoveryPass)typeof(Reader).GetMethod("PlanDiscovery", BindingFlags.Instance | BindingFlags.NonPublic)
                        .Invoke(reader, null);
                    var regions = (List<Region>)typeof(DiscoveryPass).GetField("regions", BindingFlags.Instance | BindingFlags.NonPublic)
                        .GetValue(plan);
                    Check(regions.Exists(r => address >= r.Address && address < r.Address + r.Size && r.Type == 0x20000) == (protection == 4),
                        "enumeration cache eligibility: " + protection);
                    if (protection != 4) Check(plan.SkippedDeviceBytes >= length, "device pages counted in the plan");
                    int read = (int)inspect.Invoke(reader, new object[]{ address, length, pass });
                    Check(read == (protection == 4 ? length : 0), "read cache-modified pages: " + protection);
                    Check(pass.BufferCopyCalls == 1, "one timed copy for ordinary pages only");
                    Check(pass.MappedBytesScanned == 0 && pass.MappedCopyTicks == 0, "private memory outside mapped subtotal");
                    Check((bool)readable.Invoke(reader, new object[]{ address, 0x150 }) == (protection == 4),
                        "header cache eligibility: " + protection);
                } finally { VirtualFree(memory, UIntPtr.Zero, 0x8000); }
            }
        }
    }

    // The fixture owns this zero-filled view. Skip player decoding; here we measure
    // the same planning, live queries and copies used by discovery.
    static DiscoveryPass CopyPass(Region region) {
        var pass = new DiscoveryPass(new List<Region> { region });
        for (int i = 0; i < 17; i++) pass.Add(i + 1);
        return pass;
    }
    static void TestMappedWindows() {
        const int MiB = 1024 * 1024, length = 65 * MiB;
        using (var mapping = MemoryMappedFile.CreateNew(null, length, MemoryMappedFileAccess.ReadWrite))
        using (var view = mapping.CreateViewAccessor(0, length, MemoryMappedFileAccess.ReadWrite))
        using (var process = Process.GetCurrentProcess())
        using (var reader = new Reader(process)) {
            long start = view.SafeMemoryMappedViewHandle.DangerousGetHandle().ToInt64();
            var plan = (DiscoveryPass)typeof(Reader).GetMethod("PlanDiscovery", BindingFlags.Instance | BindingFlags.NonPublic)
                .Invoke(reader, null);
            var regions = (List<Region>)typeof(DiscoveryPass).GetField("regions", BindingFlags.Instance | BindingFlags.NonPublic)
                .GetValue(plan);
            Region mapped = regions.Find(r => r.Address == start && r.Size == length);
            Check(mapped.Type == 0x40000, "mapped allocation retained in the plan");
            MethodInfo inspect = typeof(Reader).GetMethod("InspectChunk", BindingFlags.Instance | BindingFlags.NonPublic);
            var pass = CopyPass(mapped);
            Func<long, int, int> copy = (address, count) => (int)inspect.Invoke(reader, new object[]{ address, count, pass });
            pass.RunSlice(length, () => false, copy);
            Check(pass.Complete && pass.BytesRead == length && pass.MappedBytesScanned == length, "complete 65 MiB mapping");
            Check(pass.RegionQueryCalls == 3 && pass.BufferCopyCalls == 3, "bounded mapping uses three fresh queries/copies");

            pass = CopyPass(mapped);
            pass.RunSlice(32 * MiB, () => false, copy);
            Check(!pass.Complete && pass.BytesRead == 32 * MiB, "slice pauses at its byte budget");
            // Change the view after planning. The already planned second window now
            // contains a read-only MiB; skip just that part and resume past it.
            uint previous;
            Check(VirtualProtect(new IntPtr(start + 33 * MiB), new UIntPtr((uint)MiB), 2, out previous), "split owned mapped view");
            try {
                pass.RunSlice(length, () => false, copy);
                Check(pass.Complete && pass.BytesRead == length - MiB && pass.MappedBytesScanned == pass.BytesRead,
                    "late protection boundary respected across resume");
                Check(pass.RegionQueryCalls == 5 && pass.BufferCopyCalls == 4, "each live subrange is checked");
            } finally {
                uint ignored;
                Check(VirtualProtect(new IntPtr(start + 33 * MiB), new UIntPtr((uint)MiB), previous, out ignored), "restore fixture view");
            }

            // Query-only access to our own process makes a large copy consistently
            // fail while every fresh region query succeeds, without a timing race.
            var smallRange = new Region { Address = start, Size = 4 * MiB, Type = mapped.Type };
            pass = CopyPass(smallRange);
            IntPtr original = reader.Handle, queryOnly = OpenProcess(0x0400, false, process.Id);
            Check(queryOnly != IntPtr.Zero, "query-only fixture handle");
            var handleField = typeof(Reader).GetField("Handle");
            try {
                handleField.SetValue(reader, queryOnly);
                pass.RunSlice(smallRange.Size, () => false, copy);
                Check(pass.Complete && pass.BytesRead == 0 && pass.MappedBytesScanned == 0, "failed copies do not add bytes");
                Check(pass.RegionQueryCalls == 5 && pass.BufferCopyCalls == 5 && pass.FailedReads == 5,
                    "failed 4 MiB copy falls back to four fresh 1 MiB reads");
            } finally {
                handleField.SetValue(reader, original);
                CloseHandle(queryOnly);
            }
        }
    }

    static void TestWindowBudget() {
        const int MiB = 1024 * 1024;
        var entries = new List<Region> {
            new Region { Address = MiB, Size = 34 * MiB, Type = 0x40000 },
            new Region { Address = 40 * MiB, Size = 3 * MiB, Type = 0x20000 },
        };
        var pass = new DiscoveryPass(entries);
        var lengths = new List<int>();
        Func<long, int, int> identify = delegate(long start, int length) {
            lengths.Add(length);
            if (start == MiB || start == 42 * MiB) pass.Add(start);
            return length;
        };
        pass.RunSlice(5 * MiB, () => false, identify);
        Check(pass.BytesRead == 5 * MiB && pass.SelectPlayer(x => true) == 0, "early candidate waits for full pass");
        pass.RunSlice(long.MaxValue, () => false, identify);
        Check(lengths.SequenceEqual(new int[]{ 5 * MiB, 29 * MiB, MiB, MiB, MiB }),
            "resumed mapped window ends at original boundary; private pages retain 1 MiB chunks");
        Check(pass.Complete && pass.Count == 2 && pass.SelectPlayer(x => true) == 0, "late candidate still blocks selection");
    }
    static void TestPartialWordRetry() {
        for (long start = 4096; start < 4104; start++) {
            for (int read = 0; read < 24; read++) {
                long end = start + read, retry = RetryWordAddress(start, read);
                Check(retry >= start && retry <= end && end - retry < 8, "retry only the unfinished word");
                for (long word = 4096; word < start + 32; word += 8) {
                    bool inPrefix = word >= start && word + 8 <= end;
                    bool inRemainder = word >= retry && word + 8 <= start + 32;
                    int visits = (inPrefix ? 1 : 0) + (inRemainder ? 1 : 0);
                    Check(visits == (word >= start && word + 8 <= start + 32 ? 1 : 0), "no missing or duplicate candidate word");
                }
            }
        }
    }
    public static void TestDiscovery() {
        diagnosticClock = Stopwatch.StartNew();
        TestDeviceMemory();
        TestMappedWindows();
        TestWindowBudget();
        TestPartialWordRetry();
        var regions = new List<Region> {
            new Region { Address = 1000, Size = 24 }, new Region { Address = 2000, Size = 40 }
        };
        var pass = new DiscoveryPass(regions, 65536);
        var visited = new HashSet<long>();
        Func<long, int, int> inspect = delegate(long start, int count) {
            for (int i = 0; i < count; i++) {
                long at = start + i;
                Check(visited.Add(at), "visited a prefix twice");
                if (at == 1004 || at == 2038) pass.Add(at);
            }
            // Model a short OS read too: progress uses traversed work while
            // bytesScanned only reports bytes actually read.
            return count - 1;
        };
        pass.RunSlice(16, () => true, inspect);
        Check(visited.Count == 0 && pass.Progress == 0, "paused before reading");
        for (int slice = 1; slice <= 4; slice++) {
            pass.RunSlice(16, () => false, inspect);
            Check(visited.Count == slice * 16, "slice budget or resume cursor");
            if (slice < 4) {
                Check(!pass.Complete && pass.Progress == slice * 25, "progress");
                Check(pass.SelectPlayer(p => { throw new Exception("validated partial pass"); }) == 0, "partial player");
                Status("searching", "", pass.Count, pass.BytesRead, false, pass.Progress, pass);
            }
        }
        Check(pass.Complete && pass.BytesRead == 59 && pass.Count == 2, "final coverage");
        Check(pass.SelectPlayer(p => true) == 0, "ambiguous across slices");
        Check(pass.SelectPlayer(p => p == 2038) == 2038, "revalidate stale early candidate");
        Check(pass.SelectPlayer(p => false) == 0 && pass.Count == 0, "all candidates expired");

        var loading = new DiscoveryPass(regions);
        long quarterSecond = (Stopwatch.Frequency + 3) / 4;
        loading.RunSlice(24, () => false, delegate(long start, int count) {
            loading.Defer(1016); loading.Defer(1016);
            loading.RegionQueryTicks += quarterSecond;
            loading.RegionQueryCalls++;
            loading.RecordCopy(0x20000, count, 2 * quarterSecond);
            return count;
        });
        DiagnosticStage("slice-finished", loading, sliceMs: 800);
        Check(loading.Count == 0 && loading.Contains(1016), "unready header is retained without counting as a pose");
        Check(loading.SelectPlayer(p => { throw new Exception("validated pending header too early"); }) == 0, "partial pass");
        loading.RunSlice(40, () => false, delegate(long start, int count) {
            loading.RegionQueryTicks += quarterSecond;
            loading.RegionQueryCalls++;
            loading.RecordCopy(0x40000, count - 1, 2 * quarterSecond);
            loading.BufferInspectTicks += Stopwatch.Frequency;
            loading.YieldTicks += quarterSecond;
            loading.Add(2032); return count - 1;
        });
        DiagnosticStage("slice-finished", loading, sliceMs: 2100, helperCpuMs: 1172);
        Check(loading.SelectPlayer(p => true) == 0 && loading.Count == 2, "newly ready player competes with existing candidate");
        Check(loading.SelectPlayer(p => p == 1016) == 1016, "only the fresh unique player survives");

        var crowded = new DiscoveryPass(new List<Region>());
        for (int i = 1; i <= 2000; i++) crowded.Defer(i);
        Check(crowded.Complete && crowded.AmbiguousOverflow && crowded.Count == 0 && !crowded.Contains(2000), "bounded pending evidence");
        Check(crowded.SelectPlayer(p => p == 1) == 0, "untracked pending headers cannot grant a player");

        var overflow = new DiscoveryPass(new List<Region> { new Region { Address = 1, Size = 1 } });
        overflow.RunSlice(1, () => false, delegate(long start, int count) {
            for (int i = 1; i <= 100; i++) overflow.Add(i);
            return count;
        });
        Check(overflow.Complete && overflow.Count == 17 && overflow.AmbiguousOverflow, "bounded candidate evidence");
        Check(overflow.SelectPlayer(p => p == 1) == 0, "overflow cannot grant a player");
        var empty = new DiscoveryPass(new List<Region>());
        Check(empty.Complete && !empty.Progress.HasValue && empty.SelectPlayer(p => true) == 0, "empty pass");
    }
}
internal static class DiscoveryTests {
    static void Main() { PlayerPositionReader.TestDiscovery(); }
}`;

test('native discovery resumes bounded slices and only selects a fresh unique player after full coverage',
  { skip: process.platform !== 'win32' }, () => {
    const dir = path.join(root, '.build', 'position-discovery-tests');
    fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, 'discovery.cs'), executable = path.join(dir, 'discovery.exe');
    fs.writeFileSync(source, harness);
    const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    execFileSync(compiler, ['/nologo', '/unsafe+', '/platform:x64', '/define:POSITION_DIAGNOSTICS', '/main:DiscoveryTests', `/out:${executable}`,
      path.join(root, 'native', 'player-position-reader.cs'), path.join(root, 'native', 'world-drop-shiny.cs'), source],
    { windowsHide: true, stdio: 'pipe' });
    const output = execFileSync(executable, [], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const statuses = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const diagnostic = statuses.pop();
    const initial = statuses.pop();
    assert.deepEqual(initial, { type: 'reader-diagnostic', stage: 'slice-finished', helperElapsedMs: initial.helperElapsedMs,
      plannedRegions: 2, shortReads: 0, failedReads: 0, slowestChunkMs: 0, candidateCount: 0, deferredCount: 1,
      regionQueryMs: 250, regionQueryCalls: 1, bufferCopyMs: 500, bufferInspectMs: 0, yieldMs: 0, bufferCopyCalls: 1,
      mappedCopyMs: 0, mappedBytesScanned: 0, bytesScanned: 24, sliceMs: 800 });
    assert.ok(Number.isSafeInteger(diagnostic.helperElapsedMs) && diagnostic.helperElapsedMs >= 0);
    assert.deepEqual(diagnostic, { type: 'reader-diagnostic', stage: 'slice-finished', helperElapsedMs: diagnostic.helperElapsedMs,
      plannedRegions: 2, shortReads: 0, failedReads: 0, slowestChunkMs: 0, candidateCount: 1, deferredCount: 1,
      regionQueryMs: 500, regionQueryCalls: 2, bufferCopyMs: 1000, bufferInspectMs: 1000, yieldMs: 250, bufferCopyCalls: 2,
      mappedCopyMs: 500, mappedBytesScanned: 39, bytesScanned: 63, sliceMs: 2100, helperCpuMs: 1172 });
    assert.deepEqual(statuses.map(s => s.scanProgress), [25, 50, 75]);
    assert.ok(statuses.every(s => s.type === 'status' && s.status === 'searching' && s.scanCompleted === false));
    assert.ok(statuses.every(s => s.plannedScanBytes === 64 && s.skippedDeviceBytes === 65536));
  });
