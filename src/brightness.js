// Rocky brightness: direct backlight control, no shell / PowerShell spawning.
//
// Primary: WMI over COM (root\wmi) — WmiMonitorBrightness.CurrentBrightness
// for get, WmiMonitorBrightnessMethods.WmiSetBrightness for set. This is the
// path Windows itself uses for a laptop's internal panel.
// Fallback: dxva2 Get/SetMonitorBrightness (DDC/CI) — external monitors only;
// it normally fails on internal eDP/LVDS panels, which is why it is second.
// No gamma-ramp fake brightness: that only distorts colour, it is not the
// backlight, and reporting it as brightness would be dishonest.
//
// Driver API (matches core.js): getBrightness() -> Promise<percent 0-100>,
// setBrightness(percent) -> Promise<percent>. On failure both throw an Error
// whose message carries the Settings-slider fallback hint for the brain.
"use strict";

const FALLBACK_HINT =
  "Fallback: open Settings > System > Display and move the Brightness slider by its label/coordinate.";

class BrightnessError extends Error {
  constructor(message) {
    super(`${message}. ${FALLBACK_HINT}`);
    this.name = "BrightnessError";
    this.code = "brightness_unavailable";
    this.fallback = FALLBACK_HINT;
  }
}

// --- pure helpers (unit-tested on Linux) -----------------------------------

function clampPercent(value) {
  if (!Number.isFinite(value)) throw new BrightnessError(`Brightness percent must be a number, got ${value}`);
  return Math.min(100, Math.max(0, Math.round(value)));
}

// dxva2 reports a raw min..max range, not percent.
function rawToPercent(raw, min, max) {
  if (!(max > min)) return clampPercent(raw);
  return clampPercent(((raw - min) / (max - min)) * 100);
}
function percentToRaw(percent, min, max) {
  const p = clampPercent(percent);
  if (!(max > min)) return p;
  return Math.round(min + (p / 100) * (max - min));
}

// GUID wire layout: first three fields little-endian, last 8 bytes as-is.
function guidBytes(guid) {
  const hex = String(guid).replace(/[{}-]/g, "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new BrightnessError(`Bad GUID: ${guid}`);
  const b = Buffer.from(hex, "hex");
  const out = Buffer.alloc(16);
  out.writeUInt32LE(b.readUInt32BE(0), 0);
  out.writeUInt16LE(b.readUInt16BE(4), 4);
  out.writeUInt16LE(b.readUInt16BE(6), 6);
  b.copy(out, 8, 8, 16);
  return out;
}

function formatHResult(hr) {
  return "0x" + (hr >>> 0).toString(16).padStart(8, "0").toUpperCase();
}

// COM vtable indices (IUnknown: QueryInterface 0, AddRef 1, Release 2).
const VTABLE = Object.freeze({
  release: 2,
  locatorConnectServer: 3, // IWbemLocator::ConnectServer
  servicesGetObject: 6, //    IWbemServices::GetObject
  servicesExecQuery: 20, //   IWbemServices::ExecQuery
  servicesExecMethod: 24, //  IWbemServices::ExecMethod
  enumNext: 4, //             IEnumWbemClassObject::Next
  objectGet: 4, //            IWbemClassObject::Get
  objectPut: 5, //            IWbemClassObject::Put
  objectSpawnInstance: 15, // IWbemClassObject::SpawnInstance
  objectGetMethod: 19, //     IWbemClassObject::GetMethod
});

const CLSID_WBEM_LOCATOR = "4590f811-1d3a-11d0-891f-00aa004b2e24";
const IID_IWBEM_LOCATOR = "dc12a687-737f-11cf-884d-00aa004b2e24";

// --- native layer (Windows only, koffi loaded lazily) ----------------------

function createNative(loadKoffi, timeoutMs) {
  const ffi = loadKoffi();
  const ole32 = ffi.load("ole32.dll");
  const oleaut32 = ffi.load("oleaut32.dll");
  const user32 = ffi.load("user32.dll");
  const kernel32 = ffi.load("kernel32.dll");

  const coInitializeEx = ole32.func("int32_t CoInitializeEx(void *, uint32_t)");
  const coUninitialize = ole32.func("void CoUninitialize()");
  const coCreateInstance = ole32.func(
    "int32_t CoCreateInstance(const void *, void *, uint32_t, const void *, _Out_ void **)");
  const coSetProxyBlanket = ole32.func(
    "int32_t CoSetProxyBlanket(void *, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *, uint32_t)");
  const sysAllocString = oleaut32.func("void *SysAllocString(const void *)");
  const sysFreeString = oleaut32.func("void SysFreeString(void *)");
  const sysStringLen = oleaut32.func("uint32_t SysStringLen(void *)");
  const variantClear = oleaut32.func("int32_t VariantClear(void *)");
  const getLastError = kernel32.func("uint32_t GetLastError()");

  // Anonymous protos: a named type would throw "Duplicate type name" if the
  // driver is ever constructed twice in one process (same lesson as
  // windows-driver.js EnumWindows).
  const P = (result, args) => ffi.proto("__stdcall", null, result, args);
  const proto = {
    release: P("uint32_t", ["void *"]),
    connectServer: P("int32_t", ["void *", "void *", "void *", "void *", "void *", "int32_t", "void *", "void *", "_Out_ void **"]),
    getObject: P("int32_t", ["void *", "void *", "int32_t", "void *", "_Out_ void **", "_Out_ void **"]),
    execQuery: P("int32_t", ["void *", "void *", "void *", "int32_t", "void *", "_Out_ void **"]),
    execMethod: P("int32_t", ["void *", "void *", "void *", "int32_t", "void *", "void *", "_Out_ void **", "_Out_ void **"]),
    enumNext: P("int32_t", ["void *", "int32_t", "uint32_t", "_Out_ void **", "_Out_ uint32_t *"]),
    objectGet: P("int32_t", ["void *", "const void *", "int32_t", "void *", "void *", "void *"]),
    objectPut: P("int32_t", ["void *", "const void *", "int32_t", "const void *", "int32_t"]),
    spawnInstance: P("int32_t", ["void *", "int32_t", "_Out_ void **"]),
    getMethod: P("int32_t", ["void *", "const void *", "int32_t", "_Out_ void **", "_Out_ void **"]),
  };

  const wide = (s) => Buffer.from(String(s) + "\0", "utf16le");
  const isNullPtr = (p) => p == null || p === 0 || p === 0n;

  function comCall(obj, index, type, args) {
    if (isNullPtr(obj)) throw new Error("COM object is null");
    const vtable = ffi.decode(obj, "void *");
    const fn = ffi.decode(vtable, index * 8, "void *"); // x64 pointer size
    if (isNullPtr(fn)) throw new Error(`COM vtable slot ${index} is null`);
    return ffi.call(fn, type, obj, ...args);
  }
  function release(obj) {
    if (!isNullPtr(obj)) { try { comCall(obj, VTABLE.release, proto.release, []); } catch { /* already gone */ } }
  }
  function check(hr, what) {
    if (hr < 0) throw new Error(`${what} failed (${formatHResult(hr)})`);
    return hr;
  }

  // VARIANT (x64, 24 bytes): vt u16 @0, value @8.
  function variantNumber(buf) {
    const vt = buf.readUInt16LE(0);
    switch (vt) {
      case 17: return buf.readUInt8(8); //   VT_UI1
      case 18: return buf.readUInt16LE(8); // VT_UI2
      case 19: return buf.readUInt32LE(8); // VT_UI4
      case 16: return buf.readInt8(8); //    VT_I1
      case 2: return buf.readInt16LE(8); //  VT_I2
      case 3: return buf.readInt32LE(8); //  VT_I4
      case 11: return buf.readInt16LE(8) ? 1 : 0; // VT_BOOL
      default: throw new Error(`Unexpected VARIANT type ${vt} for a number`);
    }
  }
  function variantString(buf) {
    const vt = buf.readUInt16LE(0);
    if (vt !== 8) throw new Error(`Unexpected VARIANT type ${vt} for a string`); // VT_BSTR
    const ptr = buf.readBigUInt64LE(8);
    if (ptr === 0n) return null;
    return ffi.decode.string16(ptr, sysStringLen(ptr));
  }
  function makeVariant(vt, value) {
    const buf = Buffer.alloc(24);
    buf.writeUInt16LE(vt, 0);
    if (vt === 17) buf.writeUInt8(value, 8); //       VT_UI1 (Brightness)
    else if (vt === 19) buf.writeUInt32LE(value, 8); // VT_UI4 (Timeout)
    else throw new Error(`makeVariant: unsupported vt ${vt}`);
    return buf;
  }

  function getProperty(obj, name, parse) {
    const variant = Buffer.alloc(24);
    try {
      check(comCall(obj, VTABLE.objectGet, proto.objectGet, [wide(name), 0, variant, null, null]),
        `WMI Get ${name}`);
      return parse(variant);
    } finally {
      try { variantClear(variant); } catch { /* ignore */ }
    }
  }

  // Run fn(services, scope) with a connected root\wmi session. scope tracks
  // BSTRs and COM objects so everything is freed/released in reverse order.
  function withWmi(fn) {
    const bstrs = [];
    const objects = [];
    const scope = {
      bstr(s) {
        const p = sysAllocString(wide(s));
        if (isNullPtr(p)) throw new Error("SysAllocString failed (out of memory)");
        bstrs.push(p);
        return p;
      },
      keep(obj) { if (!isNullPtr(obj)) objects.push(obj); return obj; },
    };
    // COINIT_APARTMENTTHREADED=2. S_FALSE (1) = already initialised by us/Electron;
    // RPC_E_CHANGED_MODE = already initialised differently — proceed either way,
    // only uninitialise when this call took a reference (hr >= 0).
    const initHr = coInitializeEx(null, 2);
    const ownsInit = initHr >= 0;
    try {
      const locatorOut = [null];
      check(coCreateInstance(guidBytes(CLSID_WBEM_LOCATOR), null, 1 /* CLSCTX_INPROC_SERVER */,
        guidBytes(IID_IWBEM_LOCATOR), locatorOut), "CoCreateInstance(WbemLocator)");
      const locator = scope.keep(locatorOut[0]);

      const servicesOut = [null];
      check(comCall(locator, VTABLE.locatorConnectServer, proto.connectServer,
        [scope.bstr("root\\wmi"), null, null, null, 0, null, null, servicesOut]),
        "ConnectServer(root\\wmi)");
      const services = scope.keep(servicesOut[0]);

      // Impersonate so the provider may act on the panel. Best effort: some
      // setups reject the blanket yet still allow local queries.
      coSetProxyBlanket(services, 10 /* RPC_C_AUTHN_WINNT */, 0 /* RPC_C_AUTHZ_NONE */, null,
        3 /* RPC_C_AUTHN_LEVEL_CALL */, 3 /* RPC_C_IMP_LEVEL_IMPERSONATE */, null, 0 /* EOAC_NONE */);

      return fn(services, scope);
    } finally {
      for (const obj of objects.reverse()) release(obj);
      for (const b of bstrs) { try { sysFreeString(b); } catch { /* ignore */ } }
      if (ownsInit) { try { coUninitialize(); } catch { /* ignore */ } }
    }
  }

  // First instance of a fixed WQL query (queries are constants, never built
  // from caller input). Returns null when the class has no active instance.
  function queryFirst(services, scope, query) {
    const enumOut = [null];
    // WBEM_FLAG_FORWARD_ONLY (0x20) | WBEM_FLAG_RETURN_IMMEDIATELY (0x10)
    check(comCall(services, VTABLE.servicesExecQuery, proto.execQuery,
      [scope.bstr("WQL"), scope.bstr(query), 0x30, null, enumOut]), `ExecQuery ${query}`);
    const enumerator = scope.keep(enumOut[0]);
    const objOut = [null];
    const returned = [0];
    const hr = comCall(enumerator, VTABLE.enumNext, proto.enumNext,
      [timeoutMs, 1, objOut, returned]);
    if (returned[0] < 1 || isNullPtr(objOut[0])) {
      if (hr < 0) check(hr, "IEnumWbemClassObject::Next");
      return null;
    }
    return scope.keep(objOut[0]);
  }

  function wmiGetBrightness() {
    return withWmi((services, scope) => {
      const obj = queryFirst(services, scope,
        "SELECT CurrentBrightness FROM WmiMonitorBrightness WHERE Active=TRUE");
      if (!obj) throw new Error("WMI: no active WmiMonitorBrightness instance (panel/driver may not expose it)");
      return clampPercent(getProperty(obj, "CurrentBrightness", variantNumber));
    });
  }

  function wmiSetBrightness(percent) {
    return withWmi((services, scope) => {
      const instance = queryFirst(services, scope,
        "SELECT __RELPATH FROM WmiMonitorBrightnessMethods WHERE Active=TRUE");
      if (!instance) throw new Error("WMI: no active WmiMonitorBrightnessMethods instance (panel/driver may not expose it)");
      const relPath = getProperty(instance, "__RELPATH", variantString);
      if (!relPath) throw new Error("WMI: brightness instance has no __RELPATH");

      const classOut = [null];
      const callResultOut = [null];
      check(comCall(services, VTABLE.servicesGetObject, proto.getObject,
        [scope.bstr("WmiMonitorBrightnessMethods"), 0, null, classOut, callResultOut]),
        "GetObject(WmiMonitorBrightnessMethods)");
      const cls = scope.keep(classOut[0]);
      release(callResultOut[0]);

      const inSigOut = [null];
      const outSigOut = [null];
      check(comCall(cls, VTABLE.objectGetMethod, proto.getMethod,
        [wide("WmiSetBrightness"), 0, inSigOut, outSigOut]), "GetMethod(WmiSetBrightness)");
      const inSig = scope.keep(inSigOut[0]);
      scope.keep(outSigOut[0]);
      if (isNullPtr(inSig)) throw new Error("WMI: WmiSetBrightness has no input signature");

      const paramsOut = [null];
      check(comCall(inSig, VTABLE.objectSpawnInstance, proto.spawnInstance, [0, paramsOut]),
        "SpawnInstance(WmiSetBrightness params)");
      const params = scope.keep(paramsOut[0]);

      // CIM types: Timeout=uint32 (CIM_UINT32=19), Brightness=uint8 (CIM_UINT8=17).
      check(comCall(params, VTABLE.objectPut, proto.objectPut,
        [wide("Timeout"), 0, makeVariant(19, 1), 19]), "Put Timeout");
      check(comCall(params, VTABLE.objectPut, proto.objectPut,
        [wide("Brightness"), 0, makeVariant(17, percent), 17]), "Put Brightness");

      const outParamsOut = [null];
      const execResultOut = [null];
      check(comCall(services, VTABLE.servicesExecMethod, proto.execMethod,
        [scope.bstr(relPath), scope.bstr("WmiSetBrightness"), 0, null, params, outParamsOut, execResultOut]),
        "ExecMethod(WmiSetBrightness)");
      const outParams = scope.keep(outParamsOut[0]);
      release(execResultOut[0]);
      if (!isNullPtr(outParams)) {
        let returnValue = null;
        try { returnValue = getProperty(outParams, "ReturnValue", variantNumber); } catch { /* no return value */ }
        if (returnValue != null && returnValue !== 0)
          throw new Error(`WmiSetBrightness returned ${returnValue}`);
      }

      // Verify by reading back in the same session; panels may quantise to
      // supported levels, so report the real level when readable.
      try {
        const now = queryFirst(services, scope,
          "SELECT CurrentBrightness FROM WmiMonitorBrightness WHERE Active=TRUE");
        if (now) return clampPercent(getProperty(now, "CurrentBrightness", variantNumber));
      } catch { /* set already succeeded; report requested level */ }
      return percent;
    });
  }

  // --- dxva2 / DDC-CI fallback (external monitors) -------------------------
  function dxva2Monitors(fn) {
    const dxva2 = ffi.load("dxva2.dll");
    const getCount = dxva2.func("int GetNumberOfPhysicalMonitorsFromHMONITOR(void *, _Out_ uint32_t *)");
    const getMonitors = dxva2.func("int GetPhysicalMonitorsFromHMONITOR(void *, uint32_t, void *)");
    const destroy = dxva2.func("int DestroyPhysicalMonitors(uint32_t, void *)");
    const getBrightness = dxva2.func("int GetMonitorBrightness(void *, _Out_ uint32_t *, _Out_ uint32_t *, _Out_ uint32_t *)");
    const setBrightness = dxva2.func("int SetMonitorBrightness(void *, uint32_t)");

    const enumProc = ffi.pointer(ffi.proto("__stdcall", null, "int",
      ["void *", "void *", "void *", "intptr_t"]));
    const enumDisplayMonitors = user32.func("__stdcall", "EnumDisplayMonitors", "int",
      [ffi.pointer("void"), ffi.pointer("void"), enumProc, "intptr_t"]);
    const hMonitors = [];
    const cb = ffi.register((hMonitor) => { hMonitors.push(hMonitor); return 1; }, enumProc);
    try { enumDisplayMonitors(null, null, cb, 0); } finally { ffi.unregister(cb); }
    if (!hMonitors.length) throw new Error("dxva2: no display monitors found");

    const results = [];
    const errors = [];
    for (const hMonitor of hMonitors) {
      const countOut = [0];
      if (!getCount(hMonitor, countOut) || !countOut[0]) {
        errors.push(`GetNumberOfPhysicalMonitorsFromHMONITOR error ${getLastError()}`);
        continue;
      }
      const count = countOut[0];
      // PHYSICAL_MONITOR: HANDLE (8) + WCHAR[128] description (256) = 264.
      const array = Buffer.alloc(count * 264);
      if (!getMonitors(hMonitor, count, array)) {
        errors.push(`GetPhysicalMonitorsFromHMONITOR error ${getLastError()}`);
        continue;
      }
      try {
        for (let i = 0; i < count; i++) {
          const handle = array.readBigUInt64LE(i * 264);
          if (handle === 0n) continue;
          try { results.push(fn({ handle, getBrightness, setBrightness })); }
          catch (e) { errors.push(String(e.message || e)); }
        }
      } finally {
        destroy(count, array);
      }
    }
    if (!results.length)
      throw new Error(`dxva2: no monitor accepted brightness control (${errors.join("; ") || "unknown"})`);
    return results;
  }

  function dxva2GetBrightness() {
    const [percent] = dxva2Monitors(({ handle, getBrightness }) => {
      const min = [0], cur = [0], max = [0];
      if (!getBrightness(handle, min, cur, max))
        throw new Error(`GetMonitorBrightness error ${getLastError()}`);
      return rawToPercent(cur[0], min[0], max[0]);
    });
    return percent;
  }

  function dxva2SetBrightness(percent) {
    const [actual] = dxva2Monitors(({ handle, getBrightness, setBrightness }) => {
      const min = [0], cur = [0], max = [0];
      if (!getBrightness(handle, min, cur, max))
        throw new Error(`GetMonitorBrightness error ${getLastError()}`);
      if (!setBrightness(handle, percentToRaw(percent, min[0], max[0])))
        throw new Error(`SetMonitorBrightness error ${getLastError()}`);
      const min2 = [0], cur2 = [0], max2 = [0];
      return getBrightness(handle, min2, cur2, max2)
        ? rawToPercent(cur2[0], min2[0], max2[0])
        : percent;
    });
    return actual;
  }

  return { wmiGetBrightness, wmiSetBrightness, dxva2GetBrightness, dxva2SetBrightness };
}

// --- public factory ----------------------------------------------------------
// options.native is a test seam: {wmiGetBrightness, wmiSetBrightness,
// dxva2GetBrightness, dxva2SetBrightness} sync functions returning percent.
function createBrightness({ platform = process.platform, timeoutMs = 4000, loadKoffi, native } = {}) {
  const boundedTimeout = Math.min(10000, Math.max(500, Number.isFinite(timeoutMs) ? timeoutMs : 4000));
  let nativeImpl = native || null;
  let chain = Promise.resolve();

  function getNative() {
    if (platform !== "win32")
      throw new BrightnessError(`Brightness direct control needs Windows (this is ${platform})`);
    if (!nativeImpl) {
      try {
        nativeImpl = createNative(loadKoffi || (() => require("koffi")), boundedTimeout);
      } catch (e) {
        throw new BrightnessError(`Brightness native layer failed to load: ${e.message || e}`);
      }
    }
    return nativeImpl;
  }

  // Serialise: COM calls are synchronous and must not overlap. Note the
  // timeout bounds the WMI enumerator wait (Next); a hung native call cannot
  // be interrupted from JS, it can only be avoided by the bounded wait.
  function run(fn) {
    const result = chain.then(fn);
    chain = result.catch(() => {});
    return result;
  }

  async function attempt(wmiFn, dxva2Fn, what) {
    const n = getNative();
    try {
      return clampPercent(n[wmiFn]());
    } catch (wmiError) {
      try {
        return clampPercent(n[dxva2Fn]());
      } catch (dxva2Error) {
        throw new BrightnessError(
          `Could not ${what} brightness. WMI: ${wmiError.message || wmiError} | dxva2: ${dxva2Error.message || dxva2Error}`);
      }
    }
  }

  return {
    getBrightness: () => run(() => attempt("wmiGetBrightness", "dxva2GetBrightness", "read")),
    setBrightness: async (percent) => {
      const p = clampPercent(percent); // rejects with BrightnessError on NaN/non-number
      return run(async () => {
        const n = getNative();
        try {
          const actual = n.wmiSetBrightness(p);
          return Number.isFinite(actual) ? clampPercent(actual) : p;
        } catch (wmiError) {
          try {
            const actual = n.dxva2SetBrightness(p);
            return Number.isFinite(actual) ? clampPercent(actual) : p;
          } catch (dxva2Error) {
            throw new BrightnessError(
              `Could not set brightness to ${p}%. WMI: ${wmiError.message || wmiError} | dxva2: ${dxva2Error.message || dxva2Error}`);
          }
        }
      });
    },
  };
}

module.exports = {
  createBrightness,
  BrightnessError,
  FALLBACK_HINT,
  clampPercent,
  rawToPercent,
  percentToRaw,
  guidBytes,
  formatHResult,
  VTABLE,
};
