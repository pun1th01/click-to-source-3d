import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { isIntegratedGpu, type DeviceSpecs, type GpuSpec } from "@click-to-source-3d/shared";

/**
 * The computer the dev server runs on, read once: the processor and memory from
 * Node, and each graphics card from the operating system's own tools. A web page
 * can't see most of this, but the dev server is a program on the same machine.
 *
 * Nothing is installed for it. Every command runs without a shell, has a few
 * seconds to answer, and a failure only leaves a card unknown.
 */

const COMMAND_TIMEOUT_MS = 4000;

function run(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) =>
        resolve(error ? null : String(stdout))
      );
    } catch {
      resolve(null);
    }
  });
}

/** Display adapters that aren't graphics cards: remote sessions, virtual screens, fallbacks. */
const NOT_A_GPU = /basic display|basic render|remote display|virtual|indirect display|mirage|citrix|vnc|parsec|hyper-v|idd|spacedesk|displaylink|meta virtual/i;

const gpu = (name: string, vramBytes: number | null): GpuSpec => ({
  name: name.replace(/\s+/g, " ").trim(),
  vramBytes: vramBytes && vramBytes > 0 ? vramBytes : null,
  integrated: isIntegratedGpu(name),
});

/** `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`: "NVIDIA GeForce RTX 3050, 4096". */
export function parseNvidiaSmi(text: string): GpuSpec[] {
  return text
    .split(/\r?\n/)
    .map((line) => /^(.+),\s*(\d+)\s*$/.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => gpu(match[1], Number(match[2]) * 1024 * 1024));
}

/**
 * Two `reg query` outputs over the display adapters' class key, one for each card's
 * name (DriverDesc) and one for its memory (HardwareInformation.qwMemorySize, a
 * 64-bit value; the older MemorySize stops at 4 GB). Matched by the adapter's subkey.
 */
export function parseWindowsRegistry(names: string, memory: string): GpuSpec[] {
  const values = (text: string, name: string) => {
    const found = new Map<string, string>();
    let key: string | null = null;
    for (const line of text.split(/\r?\n/)) {
      if (/^HKEY_/i.test(line.trim())) {
        key = line.trim();
        continue;
      }
      const match = new RegExp(`^\\s+${name.replace(/\./g, "\\.")}\\s+REG_\\w+\\s+(.+)$`, "i").exec(line);
      if (key && match) {
        found.set(key, match[1].trim());
      }
    }
    return found;
  };

  const sizes = values(memory, "HardwareInformation.qwMemorySize");
  const list: GpuSpec[] = [];
  for (const [key, name] of values(names, "DriverDesc")) {
    if (NOT_A_GPU.test(name)) {
      continue;
    }
    const raw = sizes.get(key);
    const bytes = raw ? Number(raw.startsWith("0x") ? BigInt(raw) : raw) : null;
    list.push(gpu(name, bytes));
  }
  return list;
}

/** "8 GB", "1536 MB" as bytes. */
function sizeOf(text: unknown): number | null {
  const match = typeof text === "string" ? /([\d.]+)\s*(GB|MB)/i.exec(text) : null;
  if (!match) {
    return null;
  }
  return Math.round(Number(match[1]) * 1024 * 1024 * (match[2].toUpperCase() === "GB" ? 1024 : 1));
}

/** `system_profiler SPDisplaysDataType -json`. Apple's own chips share memory, and report none of their own. */
export function parseMacDisplays(json: string): GpuSpec[] {
  try {
    const data = JSON.parse(json) as { SPDisplaysDataType?: Array<Record<string, unknown>> };
    return (data.SPDisplaysDataType ?? [])
      .map((entry) => {
        const name = String(entry.sppci_model ?? entry._name ?? "");
        const vram = Object.entries(entry).find(([key]) => /vram/i.test(key) && !/shared/i.test(key))?.[1];
        return name ? gpu(name, sizeOf(vram)) : null;
      })
      .filter((entry): entry is GpuSpec => entry !== null && !NOT_A_GPU.test(entry.name));
  } catch {
    return [];
  }
}

/** `lspci` lines for display devices: "01:00.0 VGA compatible controller: NVIDIA Corporation GA107M [GeForce RTX 3050 Mobile] (rev a1)". */
export function parseLspci(text: string): GpuSpec[] {
  return text
    .split(/\r?\n/)
    .map((line) => /(?:VGA compatible controller|3D controller|Display controller):\s*(.+?)(?:\s*\(rev [^)]*\))?$/i.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => {
      // A marketing name in brackets is the one people know: "GeForce RTX 3050 Mobile".
      const known = /\[([^\]]+)\][^[]*$/.exec(match[1])?.[1];
      const vendor = /^(NVIDIA|Advanced Micro Devices|AMD|Intel)/i.exec(match[1])?.[1] ?? "";
      return gpu(known ? `${vendor.replace(/Advanced Micro Devices.*/i, "AMD")} ${known}`.trim() : match[1], null);
    })
    .filter((entry) => !NOT_A_GPU.test(entry.name));
}

/** AMD cards on Linux report their memory in sysfs. */
function linuxAmdVram(): number | null {
  try {
    const sizes = readdirSync("/sys/class/drm")
      .filter((name) => /^card\d+$/.test(name))
      .map((name) => {
        try {
          return Number(readFileSync(`/sys/class/drm/${name}/device/mem_info_vram_total`, "utf8"));
        } catch {
          return 0;
        }
      });
    const largest = Math.max(0, ...sizes);
    return largest > 0 ? largest : null;
  } catch {
    return null;
  }
}

/** NVIDIA's own tool, where it is installed, knows its cards' memory exactly, on any system. */
async function nvidiaCards(): Promise<GpuSpec[]> {
  const text = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  return text ? parseNvidiaSmi(text) : [];
}

async function systemCards(platform: string): Promise<GpuSpec[]> {
  if (platform === "win32") {
    const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}";
    const [names, memory] = await Promise.all([
      run("reg", ["query", key, "/s", "/v", "DriverDesc"]),
      run("reg", ["query", key, "/s", "/v", "HardwareInformation.qwMemorySize"]),
    ]);
    return names ? parseWindowsRegistry(names, memory ?? "") : [];
  }
  if (platform === "darwin") {
    const json = await run("system_profiler", ["SPDisplaysDataType", "-json"]);
    return json ? parseMacDisplays(json) : [];
  }
  const text = await run("lspci", []);
  const cards = text ? parseLspci(text) : [];
  const amd = cards.find((card) => /\bamd\b|radeon/i.test(card.name) && !card.integrated);
  if (amd && amd.vramBytes === null) {
    amd.vramBytes = linuxAmdVram();
  }
  return cards;
}

/** Cards from both sources, with NVIDIA's own memory figures where they name the same card. */
export function mergeGpus(system: GpuSpec[], nvidia: GpuSpec[]): GpuSpec[] {
  const words = (name: string) => name.toLowerCase().replace(/nvidia|geforce|laptop|gpu|mobile/g, " ").split(/\W+/).filter(Boolean).join(" ");
  const merged = system.map((card) => {
    const exact = nvidia.find((other) => words(other.name) === words(card.name));
    return exact ? { ...card, vramBytes: exact.vramBytes ?? card.vramBytes } : card;
  });
  for (const card of nvidia) {
    if (!merged.some((other) => words(other.name) === words(card.name))) {
      merged.push(card);
    }
  }
  // The most capable first: a separate card before a built-in one, then by memory.
  return merged.sort(
    (a, b) => Number(a.integrated) - Number(b.integrated) || (b.vramBytes ?? 0) - (a.vramBytes ?? 0)
  );
}

let detected: Promise<DeviceSpecs> | null = null;

/** This computer, read once and remembered. Never fails: what can't be read is left out. */
export function detectDevice(): Promise<DeviceSpecs> {
  detected ??= (async () => {
    const cpus = os.cpus();
    const [system, nvidia] = await Promise.all([
      systemCards(process.platform).catch(() => []),
      nvidiaCards().catch(() => []),
    ]);
    return {
      platform: process.platform,
      cpu: { model: (cpus[0]?.model ?? "unknown processor").replace(/\s+/g, " ").trim(), threads: cpus.length },
      memory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
      gpus: mergeGpus(system, nvidia),
    };
  })();
  return detected.then((device) => ({ ...device, memory: { ...device.memory, freeBytes: os.freemem() } }));
}
