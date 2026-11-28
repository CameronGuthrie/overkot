'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
// Drive the production reader with synthetic work and memory owned by the fixture.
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
                    Check((bool)readable.Invoke(reader, new object[]{ address, 0x150 }) == (protection == 4),
                        "header cache eligibility: " + protection);
                } finally { VirtualFree(memory, UIntPtr.Zero, 0x8000); }
            }
        }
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
            // Seed three recognizable headers, with no avatar yet. The first
            // header's type lives in the next window, eight bytes past its vtable.
            var profile = new ImageProfile {
                Base = start, Size = 16384, Code = 4096, CodeSize = 4096,
                Data = 8192, DataSize = 4096, Metadata = 12288, MetadataSize = 4096,
                PlayerVtable = start + 8192, PlayerType = start + 12288
            };
            const BindingFlags fields = BindingFlags.Instance | BindingFlags.NonPublic;
            typeof(Reader).GetField("profile", fields).SetValue(reader, profile);
            ((HashSet<long>)typeof(Reader).GetField("playerTypes", fields).GetValue(reader)).Add(profile.PlayerType);
            view.Write(8192, start + 4096);
            const int boundary = 32 * MiB - 8, middle = 33 * MiB, after = 34 * MiB;
            foreach (int offset in new int[]{ boundary, middle, after }) {
                view.Write(offset, profile.PlayerVtable);
                view.Write(offset + 8, profile.PlayerType);
            }
            var pass = new DiscoveryPass(new List<Region> { mapped });
            var windows = new List<int>();
            Func<long, int, int> copy = delegate(long address, int count) {
                windows.Add(count);
                return (int)inspect.Invoke(reader, new object[]{ address, count, pass });
            };
            pass.RunSlice(length, () => false, copy);
            Check(pass.Complete && pass.BytesRead == length, "complete 65 MiB mapping");
            Check(windows.SequenceEqual(new int[]{ 32 * MiB, 32 * MiB, MiB }), "three bounded windows delivered to InspectChunk");
            Check(pass.Contains(start + boundary) && pass.Contains(start + middle) && pass.Contains(start + after),
                "boundary header and both later headers reached");

            pass = new DiscoveryPass(new List<Region> { mapped });
            pass.RunSlice(32 * MiB, () => false, copy);
            Check(!pass.Complete && pass.BytesRead == 32 * MiB, "slice pauses at its byte budget");
            Check(pass.Contains(start + boundary) && !pass.Contains(start + middle), "boundary header recognized before next window");
            // Change the view after planning. The already planned second window now
            // contains a read-only MiB; skip just that part and resume past it.
            uint previous;
            Check(VirtualProtect(new IntPtr(start + 33 * MiB), new UIntPtr((uint)MiB), 2, out previous), "split owned mapped view");
            try {
                pass.RunSlice(length, () => false, copy);
                Check(pass.Complete && pass.BytesRead == length - MiB, "scan skipped exactly the newly read-only MiB");
                Check(!pass.Contains(start + middle) && pass.Contains(start + after), "scan continued beyond the read-only range");
            } finally {
                uint ignored;
                Check(VirtualProtect(new IntPtr(start + 33 * MiB), new UIntPtr((uint)MiB), previous, out ignored), "restore fixture view");
            }

            // A query-only handle to our own process forces the large read and its retries to fail.
            var smallRange = new Region { Address = start, Size = 4 * MiB, Type = mapped.Type };
            pass = new DiscoveryPass(new List<Region> { smallRange });
            IntPtr original = reader.Handle, queryOnly = OpenProcess(0x0400, false, process.Id);
            Check(queryOnly != IntPtr.Zero, "query-only fixture handle");
            var handleField = typeof(Reader).GetField("Handle");
            try {
                handleField.SetValue(reader, queryOnly);
                pass.RunSlice(smallRange.Size, () => false, copy);
                Check(pass.Complete && pass.BytesRead == 0, "a failed large read completes without adding unread bytes");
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
        loading.RunSlice(24, () => false, delegate(long start, int count) {
            loading.Defer(1016); loading.Defer(1016);
            return count;
        });
        Check(loading.Count == 0 && loading.Contains(1016), "unready header is retained without counting as a pose");
        Check(loading.SelectPlayer(p => { throw new Exception("validated pending header too early"); }) == 0, "partial pass");
        loading.RunSlice(40, () => false, delegate(long start, int count) {
            loading.Add(2032); return count;
        });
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
    execFileSync(compiler, ['/nologo', '/unsafe+', '/platform:x64', '/main:DiscoveryTests', `/out:${executable}`,
      path.join(root, 'native', 'player-position-reader.cs'), path.join(root, 'native', 'world-drop-shiny.cs'), source],
    { windowsHide: true, stdio: 'pipe' });
    const output = execFileSync(executable, [], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const statuses = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(statuses.map(s => s.scanProgress), [25, 50, 75]);
    assert.ok(statuses.every(s => s.type === 'status' && s.status === 'searching' && s.scanCompleted === false));
    assert.ok(statuses.every(s => s.plannedScanBytes === 64 && s.skippedDeviceBytes === 65536));
  });
