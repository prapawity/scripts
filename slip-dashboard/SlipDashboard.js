// ========================================================
// FORK NOTICE: Modified copy of SlipDashboard by kohi.day (CC BY-NC-SA 4.0).
// Changes: removed announcement feed, remote update check, feedback form and
// arbitrary URL opening. Only network call left: open.er-api.com (FX rates).
// Personal Finance OS & Slip Tracker (v6.14.0)
// Author: kohi.day (https://www.kohi.day | https://go.kohi.day/slip-dashboard)
// Copyright (c) 2026 kohi.day. Some rights reserved.
// License: Creative Commons Attribution-NonCommercial-ShareAlike 4.0 (CC BY-NC-SA 4.0)
// SPDX-License-Identifier: CC-BY-NC-SA-4.0
// เงื่อนไข: ใช้งานและดัดแปลงได้ฟรี ห้ามนำไปจำหน่ายเชิงพาณิชย์ และต้องคงเครดิต kohi.day ไว้เสมอ
// Details: https://creativecommons.org/licenses/by-nc-sa/4.0/deed.th
// Storage: Permanent iCloud Drive Storage + Auto-Heal Dates
// Features: BOT Slip Verify Mini-QR TLV (29 Banks), Smart Merchant Memory,
//           Month Switcher, Monthly Budget, PromptPay Receive QR (App & Widgets), JSON Backup
// ========================================================

const APP_VERSION = "6.14.0";
const UPDATE_SCRIPT_URL = ""; // FORK: disabled remote self-update check
const ANNOUNCEMENT_FEED_URL = ""; // FORK: disabled announcement feed (sent install_id/record_count)
const FEEDBACK_FORM_BASE = ""; // FORK: disabled feedback form (could send slip text)

function extractVersionFromScriptHeader(scriptText) {
  if (!scriptText || typeof scriptText !== "string") return "";
  const head = scriptText.slice(0, 600);
  const m = head.match(/\bv(\d+\.\d+\.\d+)\b/i);
  return m ? m[1] : "";
}

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

const Storage = {
  getFM() {
    try {
      const icloud = FileManager.iCloud();
      icloud.documentsDirectory();
      return { fm: icloud, isCloud: true };
    } catch (e) {
      return { fm: FileManager.local(), isCloud: false };
    }
  },

  dbPath() {
    const { fm } = this.getFM();
    return fm.joinPath(fm.documentsDirectory(), "expense_slips_db.json");
  },

  settingsPath() {
    const { fm } = this.getFM();
    return fm.joinPath(fm.documentsDirectory(), "expense_settings.json");
  },

  archivePath(year) {
    const { fm } = this.getFM();
    return fm.joinPath(fm.documentsDirectory(), "expense_archive_" + year + ".json");
  },

  getRetentionCutoffDate(refNow) {
    const d = refNow ? safeDate(refNow) : new Date();
    // Rolling 18 Months: เก็บปีปัจจุบันเต็มปี + ครึ่งปีหลัง (ก.ค.–ธ.ค.) ของปีก่อนหน้า (ตั้งแต่วันที่ 1 ก.ค. เวลา 00:00:00)
    return new Date(d.getFullYear() - 1, 6, 1, 0, 0, 0, 0);
  },

  getExact18MonthCutoff(refNow) {
    const d = refNow ? safeDate(refNow) : new Date();
    d.setMonth(d.getMonth() - 18);
    return d;
  },

  cleanupOldRecords18Months(records, refNow) {
    if (!Array.isArray(records) || records.length === 0) {
      return { kept: [], removedCount: 0 };
    }
    const cutoffMs = this.getExact18MonthCutoff(refNow).getTime();
    const kept = [];
    let removedCount = 0;
    for (let i = 0; i < records.length; i++) {
      const item = records[i];
      if (safeDate(item.date).getTime() < cutoffMs) {
        removedCount++;
      } else {
        kept.push(item);
      }
    }
    if (removedCount > 0) {
      this.saveData(kept);
    }
    return { kept, removedCount };
  },

  mergeArchiveRecords(existingList, incomingList) {
    const combined = [];
    const seenIds = new Set();
    const seenRefs = new Set();
    const seenComposite = new Set();

    const pushUnique = (rawItem) => {
      if (!rawItem || !(Number(rawItem.amount) > 0)) return;
      const isoDate = safeDate(rawItem.date).toISOString();
      const idStr = rawItem.id ? String(rawItem.id) : "";
      const refStr = rawItem.ref ? String(rawItem.ref) : "";
      const hasRealRef = refStr && !refStr.startsWith("CC-") && !refStr.startsWith("MANUAL-");
      const compKey = isoDate + "|" + Number(rawItem.amount).toFixed(2) + "|" + String(rawItem.receiver || "");

      if (idStr && seenIds.has(idStr)) return;
      if (hasRealRef && seenRefs.has(refStr)) return;
      if (seenComposite.has(compKey)) return;

      if (idStr) seenIds.add(idStr);
      if (hasRealRef) seenRefs.add(refStr);
      seenComposite.add(compKey);

      combined.push({
        ...rawItem,
        id: idStr || String(Date.now() + Math.random()),
        date: isoDate,
        amount: Number(rawItem.amount),
        note: rawItem.note !== undefined ? rawItem.note : ""
      });
    };

    if (Array.isArray(existingList)) existingList.forEach(pushUnique);
    if (Array.isArray(incomingList)) incomingList.forEach(pushUnique);

    combined.sort((a, b) => safeDate(a.date).getTime() - safeDate(b.date).getTime());
    return combined;
  },

  async archiveOldRecordsIfNeeded(records, options) {
    const opts = options || {};
    if (!Array.isArray(records) || records.length === 0) {
      return { activeRecords: [], archivedCount: 0, archivedYears: [] };
    }
    const refNow = opts.now ? safeDate(opts.now) : new Date();
    const cutoffMs = this.getRetentionCutoffDate(refNow).getTime();

    // Fast-path: ตรวจสอบใน RAM ก่อน หากทุกรายการอยู่ในช่วง 18 เดือนอยู่แล้วให้คืนค่าทันที (0 Disk I/O)
    let hasExpired = false;
    for (let i = 0; i < records.length; i++) {
      if (safeDate(records[i].date).getTime() < cutoffMs) {
        hasExpired = true;
        break;
      }
    }
    if (!hasExpired) {
      return { activeRecords: records, archivedCount: 0, archivedYears: [] };
    }

    const activeRecords = [];
    const buckets = {};
    for (let i = 0; i < records.length; i++) {
      const item = records[i];
      const dt = safeDate(item.date);
      const yr = dt.getFullYear();
      if (dt.getTime() < cutoffMs && yr >= 1970) {
        if (!buckets[yr]) buckets[yr] = [];
        buckets[yr].push({ ...item, date: dt.toISOString() });
      } else {
        activeRecords.push(item);
      }
    }

    const yearKeys = Object.keys(buckets).sort();
    if (yearKeys.length === 0) {
      return { activeRecords: records, archivedCount: 0, archivedYears: [] };
    }

    const { fm, isCloud } = this.getFM();
    let archivedCount = 0;
    const archivedYears = [];

    for (let y = 0; y < yearKeys.length; y++) {
      const yrKey = yearKeys[y];
      const batch = buckets[yrKey];
      const archPath = this.archivePath(yrKey);
      try {
        await this.ensureDownloaded(fm, isCloud, archPath);
        let existing = [];
        if (fm.fileExists(archPath)) {
          const rawStr = fm.readString(archPath);
          if (rawStr) {
            const parsed = JSON.parse(rawStr);
            if (Array.isArray(parsed)) existing = parsed;
            else if (parsed && Array.isArray(parsed.records)) existing = parsed.records;
          }
        }
        const merged = this.mergeArchiveRecords(existing, batch);
        const payload = {
          version: APP_VERSION,
          archiveYear: Number(yrKey),
          updatedAt: new Date().toISOString(),
          count: merged.length,
          records: merged
        };
        fm.writeString(archPath, JSON.stringify(payload, null, 2));
        archivedCount += batch.length;
        archivedYears.push(Number(yrKey));
      } catch (err) {
        // Fail-safe: หากเขียนไฟล์ Archive ไม่สำเร็จ ให้คงรายการชุดนั้นไว้ใน Active DB ไม่ให้ข้อมูลสูญหาย
        for (let k = 0; k < batch.length; k++) {
          activeRecords.push(batch[k]);
        }
      }
    }

    if (archivedCount > 0 && opts.persistActive !== false) {
      this.saveData(activeRecords);
    }
    return { activeRecords, archivedCount, archivedYears };
  },

  async ensureDownloaded(fm, isCloud, filePath) {
    try {
      if (isCloud && fm.isFileStoredIniCloud(filePath) && !fm.isFileDownloaded(filePath)) {
        await fm.downloadFileFromiCloud(filePath);
      }
    } catch (e) {}
  },

  async loadData() {
    const { fm, isCloud } = this.getFM();
    const p = this.dbPath();
    await this.ensureDownloaded(fm, isCloud, p);
    if (fm.fileExists(p)) {
      try {
        const str = fm.readString(p);
        if (!str) return [];
        const raw = JSON.parse(str);
        if (!Array.isArray(raw)) return [];
        return raw.map(item => {
          item.date = safeDate(item.date).toISOString();
          if (!item.channel) {
            if (item.bank && item.bank.includes("💳")) item.channel = "card";
            else if (item.bank && item.bank.includes("💵")) item.channel = "manual";
            else item.channel = "slip";
          }
          if (item.note === undefined) item.note = "";
          return item;
        });
      } catch (e) {}
    }
    return [];
  },

  saveData(data) {
    const json = JSON.stringify(data);
    const { fm, isCloud } = this.getFM();
    fm.writeString(this.dbPath(), json);
    if (isCloud) {
      try {
        const localFm = FileManager.local();
        const lp = localFm.joinPath(localFm.documentsDirectory(), "expense_slips_db.json");
        localFm.writeString(lp, json);
      } catch (e) {}
    }
  },

  parseSettingsObj(parsed) {
    if (!parsed || typeof parsed !== "object") return null;
    const rawPp = typeof parsed.promptPayId === "string" ? parsed.promptPayId.replace(/\D/g, "") : "";
    const rawShowQr = parsed.showWidgetQr;
    const showQr = !(rawShowQr === false || rawShowQr === "false" || rawShowQr === "0" || rawShowQr === 0);
    return {
      monthlyBudget: Number(parsed.monthlyBudget) > 0 ? Number(parsed.monthlyBudget) : 0,
      merchantMemory: (parsed.merchantMemory && typeof parsed.merchantMemory === "object") ? parsed.merchantMemory : {},
      promptPayId: (rawPp.length === 10 || rawPp.length === 13) ? rawPp : "",
      promptPayName: typeof parsed.promptPayName === "string" ? parsed.promptPayName.trim().slice(0, 60) : "",
      showWidgetQr: showQr,
      autoArchive18m: Boolean(parsed.autoArchive18m === true || parsed.autoArchive18m === "1" || parsed.autoArchive18m === "true"),
      theme: parsed.theme === "light" ? "light" : "dark",
      cycleMode: parsed.cycleMode === "payday" ? "payday" : "calendar",
      paydayDate: (Number(parsed.paydayDate) >= 1 && Number(parsed.paydayDate) <= 31) ? Math.floor(Number(parsed.paydayDate)) : 1,
      privacyMode: Boolean(parsed.privacyMode === true || parsed.privacyMode === "1" || parsed.privacyMode === "true"),
      customCategories: Array.isArray(parsed.customCategories) ? parsed.customCategories.map(s => String(s).trim()).filter(Boolean).slice(0, 30) : [],
      _updatedAt: Number(parsed._updatedAt) || 0
    };
  },

  async loadSettings() {
    const defaults = { monthlyBudget: 0, merchantMemory: {}, promptPayId: "", promptPayName: "", showWidgetQr: true, autoArchive18m: false, theme: "dark", cycleMode: "calendar", paydayDate: 1, privacyMode: false, customCategories: [], _updatedAt: 0 };
    const { fm, isCloud } = this.getFM();
    const p = this.settingsPath();
    await this.ensureDownloaded(fm, isCloud, p);

    let cloudObj = null;
    if (fm.fileExists(p)) {
      try {
        const str = fm.readString(p);
        if (str) cloudObj = this.parseSettingsObj(JSON.parse(str));
      } catch (e) {}
    }

    let localObj = null;
    if (isCloud) {
      try {
        const localFm = FileManager.local();
        const lp = localFm.joinPath(localFm.documentsDirectory(), "expense_settings.json");
        if (localFm.fileExists(lp)) {
          const lStr = localFm.readString(lp);
          if (lStr) localObj = this.parseSettingsObj(JSON.parse(lStr));
        }
      } catch (e) {}
    }

    // เลือกค่าที่อัปเดตล่าสุดระหว่าง Local App Group (0ms ทันทีสำหรับ Widget) กับ iCloud Drive
    if (localObj && cloudObj) {
      return (localObj._updatedAt >= cloudObj._updatedAt) ? localObj : cloudObj;
    }
    return localObj || cloudObj || defaults;
  },

  saveSettings(settings) {
    const rawPp = typeof settings.promptPayId === "string" ? settings.promptPayId.replace(/\D/g, "") : "";
    const rawShowQr = settings.showWidgetQr;
    const showQr = !(rawShowQr === false || rawShowQr === "false" || rawShowQr === "0" || rawShowQr === 0);
    const clean = {
      monthlyBudget: Number(settings.monthlyBudget) > 0 ? Number(settings.monthlyBudget) : 0,
      merchantMemory: (settings.merchantMemory && typeof settings.merchantMemory === "object") ? settings.merchantMemory : {},
      promptPayId: (rawPp.length === 10 || rawPp.length === 13) ? rawPp : "",
      promptPayName: typeof settings.promptPayName === "string" ? settings.promptPayName.trim().slice(0, 60) : "",
      showWidgetQr: showQr,
      autoArchive18m: Boolean(settings.autoArchive18m === true || settings.autoArchive18m === "1" || settings.autoArchive18m === "true"),
      theme: settings.theme === "light" ? "light" : "dark",
      cycleMode: settings.cycleMode === "payday" ? "payday" : "calendar",
      paydayDate: (Number(settings.paydayDate) >= 1 && Number(settings.paydayDate) <= 31) ? Math.floor(Number(settings.paydayDate)) : 1,
      privacyMode: Boolean(settings.privacyMode === true || settings.privacyMode === "1" || settings.privacyMode === "true"),
      customCategories: Array.isArray(settings.customCategories) ? settings.customCategories.map(s => String(s).trim()).filter(Boolean).slice(0, 30) : [],
      _updatedAt: Date.now()
    };
    const json = JSON.stringify(clean);

    // บันทึกลงทั้ง Local App Group (เพื่อให้ Widget เห็นค่าใหม่ทันทีโดยไม่ติด iCloud sync lag) และ iCloud Drive
    try {
      const localFm = FileManager.local();
      const lp = localFm.joinPath(localFm.documentsDirectory(), "expense_settings.json");
      localFm.writeString(lp, json);
    } catch (e) {}

    const { fm } = this.getFM();
    fm.writeString(this.settingsPath(), json);
  }
};

// --------------------------------------------------------
// 1. Smart Merchant Memory Engine
// --------------------------------------------------------

const IGNORED_MERCHANT_KEYS = new Set([
  "", "ไม่ทราบชื่อผู้รับ", "บัตรเครดิต (ไม่ระบุร้าน)", "ค่าใช้จ่ายทั่วไป", "ไม่ทราบชื่อ",
  "เติมเงิน", "เติมเงินพร้อมเพย์", "พร้อมเพย์", "promptpay", "qr", "thai qr", "qr payment", "e-wallet", "g-wallet",
  "line pay", "linepay", "line pay merchant"
]);

function normalizeMerchantKey(name) {
  if (!name || typeof name !== "string") return "";
  const cleaned = name.trim().replace(/\s+/g, " ");
  if (IGNORED_MERCHANT_KEYS.has(cleaned) || IGNORED_MERCHANT_KEYS.has(cleaned.toLowerCase())) return "";
  return cleaned.toLowerCase();
}

const MerchantMemory = {
  apply(settings, rawReceiver, fallbackCategory) {
    const key = normalizeMerchantKey(rawReceiver);
    if (key && settings && settings.merchantMemory && settings.merchantMemory[key]) {
      const rule = settings.merchantMemory[key];
      return {
        receiver: rule.alias || rawReceiver,
        rawReceiver: rawReceiver,
        category: rule.category || fallbackCategory
      };
    }
    return {
      receiver: rawReceiver,
      rawReceiver: rawReceiver,
      category: fallbackCategory
    };
  },

  learn(settings, rawReceiver, currentReceiver, newCategory, newReceiverName) {
    if (!settings) return false;
    if (!settings.merchantMemory) settings.merchantMemory = {};
    const baseName = rawReceiver || currentReceiver;
    const key = normalizeMerchantKey(baseName);
    if (!key) return false;

    const existing = settings.merchantMemory[key] || {};
    const trimmedNewName = (newReceiverName || "").trim();
    let alias = existing.alias || "";

    if (trimmedNewName && !IGNORED_MERCHANT_KEYS.has(trimmedNewName)) {
      if (normalizeMerchantKey(trimmedNewName) !== key) {
        alias = trimmedNewName;
      } else {
        alias = "";
      }
    }

    const finalCat = newCategory || existing.category || "📦 ทั่วไป";
    settings.merchantMemory[key] = {
      category: finalCat,
      rawName: baseName,
      ...(alias ? { alias: alias } : {})
    };
    return true;
  }
};

// --------------------------------------------------------
// 2. Date & Time Normalization + Future-Year Sanity Guard
// --------------------------------------------------------

function normalizeYear(yr) {
  if (!yr) return new Date().getFullYear();
  let y = parseInt(yr, 10);
  if (isNaN(y)) return new Date().getFullYear();
  if (y >= 2400 && y <= 2700) return y - 543;
  if (y >= 1990 && y < 2200) return y;
  if (y >= 40 && y < 100) return 1957 + y;
  if (y < 40) return 2000 + y;
  return y;
}

function safeDate(dateVal) {
  if (!dateVal) return new Date();
  let d = (dateVal instanceof Date) ? new Date(dateVal.getTime()) : new Date(dateVal);
  if (isNaN(d.getTime())) return new Date();
  let yr = d.getFullYear();
  if (yr >= 2400 && yr <= 2700) d.setFullYear(yr - 543);
  else if (yr >= 2060 && yr <= 2099) d.setFullYear(yr - 43);
  return d;
}

function clampFutureSlipDate(d) {
  if (!d || isNaN(d.getTime())) return new Date();
  const now = new Date();
  const maxFutureMs = 48 * 60 * 60 * 1000;
  if (d.getTime() - now.getTime() > maxFutureMs) {
    d.setFullYear(now.getFullYear());
    if (d.getTime() - now.getTime() > maxFutureMs) {
      return now;
    }
  }
  return d;
}

function toLocalYMD(d) {
  if (!d) return "";
  const dt = safeDate(d);
  if (isNaN(dt.getTime())) return "";
  const yr = dt.getFullYear();
  const mo = String(dt.getMonth() + 1).padStart(2, "0");
  const da = String(dt.getDate()).padStart(2, "0");
  return yr + "-" + mo + "-" + da;
}

function extractDateFromRef(text, explicitRef) {
  const candidates = [];
  if (explicitRef) candidates.push(explicitRef);
  if (text) {
    const ref = extractRefId(text);
    if (ref && !candidates.includes(ref)) candidates.push(ref);
    const qrEmbedded = text.match(/0103\d{3}02\d{2}([A-Za-z0-9\-_]{10,40})/);
    if (qrEmbedded && qrEmbedded[1] && !candidates.includes(qrEmbedded[1])) candidates.push(qrEmbedded[1]);
  }
  if (candidates.length === 0) return null;

  const maxYr = new Date().getFullYear() + 1;
  for (const cand of candidates) {
    const s = String(cand);
    const m = s.match(/^[A-Za-z]{0,4}(20[1-4]\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[A-Za-z0-9]{3,}/);
    if (m) {
      const yr = parseInt(m[1], 10);
      const mon = parseInt(m[2], 10) - 1;
      const day = parseInt(m[3], 10);
      const check = new Date(yr, mon, day);
      if (yr >= 2015 && yr <= maxYr && check.getFullYear() === yr && check.getMonth() === mon && check.getDate() === day) {
        return { yr, mon, day };
      }
    }
    // รองรับรหัสอ้างอิงรูปแบบ YYMMDD เช่น Kept (MIR0002611188001446546091 -> 261118 = 2026-11-18)
    const mShort = s.match(/^[A-Za-z]{2,5}0{0,4}(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{6,}/);
    if (mShort) {
      const yr = 2000 + parseInt(mShort[1], 10);
      const mon = parseInt(mShort[2], 10) - 1;
      const day = parseInt(mShort[3], 10);
      const check = new Date(yr, mon, day);
      if (yr >= 2015 && yr <= maxYr && check.getFullYear() === yr && check.getMonth() === mon && check.getDate() === day) {
        return { yr, mon, day };
      }
    }
  }
  return null;
}

function parseSlipDateTimeToISO(text, explicitRef) {
  if (!text && !explicitRef) return new Date().toISOString();
  text = text || "";

  // รองรับทั้งชื่อเดือนเต็ม ตัวย่อมีจุดครบ จุดตกหล่น (พ.ย / พย.) หรือมีช่องว่างคั่น (พ. ย.)
  const MONTH_PATTERNS = [
    { mon: 0, re: "มกราคม|ม\\.?\\s*ค\\.?|january|jan\\b\\.?" },
    { mon: 1, re: "กุมภาพันธ์|ก\\.?\\s*พ\\.?|february|feb\\b\\.?" },
    { mon: 2, re: "มีนาคม|มี\\.?\\s*ค\\.?|march|mar\\b\\.?" },
    { mon: 3, re: "เมษายน|เม\\.?\\s*ย\\.?|april|apr\\b\\.?" },
    { mon: 4, re: "พฤษภาคม|พ\\.?\\s*ค\\.?|may\\b\\.?" },
    { mon: 5, re: "มิถุนายน|มิ\\.?\\s*ย\\.?|june|jun\\b\\.?" },
    { mon: 6, re: "กรกฎาคม|ก\\.?\\s*ค\\.?|july|jul\\b\\.?" },
    { mon: 7, re: "สิงหาคม|ส\\.?\\s*ค\\.?|august|aug\\b\\.?" },
    { mon: 8, re: "กันยายน|ก\\.?\\s*ย\\.?|september|sept\\b\\.?|sep\\b\\.?" },
    { mon: 9, re: "ตุลาคม|ต\\.?\\s*ค\\.?|october|oct\\b\\.?" },
    { mon: 10, re: "พฤศจิกายน|พ\\.?\\s*ย\\.?|november|nov\\b\\.?" },
    { mon: 11, re: "ธันวาคม|ธ\\.?\\s*ค\\.?|december|dec\\b\\.?" }
  ];

  // ตารางแก้คำอ่านเดือนย่อไทยเพี้ยนจาก iOS Vision OCR (เช่น "พ.ย." -> "W.g.", "W.8.", "ธ.ค." -> "S.A.", "s.n.")
  const OCR_GARBLED_MONTH_MAP = {
    // ม.ค. (Jan = 0)
    "ua": 0, "uc": 0, "uo": 0, "mc": 0, "md": 0, "มด": 0, "มต": 0, "นค": 0,
    // ก.พ. (Feb = 1)
    "uw": 1, "vw": 1, "rw": 1, "hw": 1, "nw": 1, "nm": 1, "um": 1, "vm": 1, "7w": 1,
    "ถพ": 1, "ภพ": 1, "ทพ": 1, "กผ": 1, "กฟ": 1, "nพ": 1, "กw": 1, "กm": 1,
    // มี.ค. (Mar = 2)
    "mia": 2, "mic": 2, "mio": 2, "nia": 2, "nic": 2, "uic": 2, "uac": 2, "mec": 2, "mea": 2, "wea": 2,
    "มีด": 2, "มีต": 2, "มิค": 2, "นีค": 2,
    // เม.ย. (Apr = 3)
    "meg": 3, "mey": 3, "me8": 3, "tug": 3, "tuy": 3, "tu8": 3, "lug": 3, "luy": 3, "lu8": 3,
    "iug": 3, "iuy": 3, "iu8": 3, "1ug": 3, "1uy": 3, "1u8": 3, "eug": 3, "euy": 3, "aug": 3, "auy": 3,
    "lng": 3, "lny": 3, "tng": 3, "tny": 3,
    "เมบ": 3, "เมข": 3, "เมง": 3, "เม8": 3, "เนย": 3, "เณย": 3, "เมg": 3,
    // พ.ค. (May = 4)
    "wa": 4, "wc": 4, "wo": 4, "wd": 4, "wn": 4,
    "พด": 4, "พต": 4, "ผค": 4, "ฟค": 4, "พa": 4, "พc": 4, "wค": 4,
    // มิ.ย. (Jun = 5)
    "mig": 5, "miy": 5, "mi8": 5, "mi3": 5, "nig": 5, "niy": 5, "ni8": 5, "uig": 5, "uiy": 5, "ui8": 5,
    "vig": 5, "viy": 5,
    "มิบ": 5, "มิข": 5, "มิง": 5, "มิ8": 5, "นิย": 5, "มีย": 5, "มิg": 5,
    // ก.ค. (Jul = 6)
    "nc": 6, "va": 6, "vc": 6, "ra": 6, "rc": 6, "ha": 6, "hc": 6, "7a": 6, "7c": 6,
    "กด": 6, "กต": 6, "ถค": 6, "ภค": 6, "ทค": 6, "กa": 6, "กc": 6, "nค": 6,
    // ส.ค. (Aug = 7)
    "ac": 7, "aa": 7, "ao": 7, "sc": 7, "5a": 7, "5c": 7, "5o": 7,
    "ลค": 7, "ศค": 7, "ษค": 7, "สด": 7, "สต": 7, "สa": 7, "สc": 7, "aค": 7, "sค": 7,
    // ก.ย. (Sep = 8)
    "ng": 8, "ny": 8, "ug": 8, "uy": 8, "u8": 8, "vg": 8, "vy": 8, "v8": 8,
    "rg": 8, "ry": 8, "r8": 8, "hg": 8, "hy": 8, "h8": 8, "7g": 8, "7y": 8, "78": 8,
    "ถย": 8, "ภย": 8, "ทย": 8, "กบ": 8, "กข": 8, "กง": 8, "ก8": 8, "กg": 8, "nย": 8,
    // ต.ค. (Oct = 9)
    "dc": 9, "da": 9, "tc": 9, "ta": 9,
    "ดค": 9, "ตด": 9, "ตต": 9, "ตa": 9, "ตc": 9, "ดa": 9, "ดc": 9,
    // พ.ย. (Nov = 10)
    "wg": 10, "wy": 10, "wu": 10, "wv": 10, "wj": 10, "w3": 10,
    "mg": 10, "my": 10, "mu": 10, "mv": 10, "mj": 10, "m3": 10,
    "w8": 10, "n8": 10, "m8": 10,
    "พบ": 10, "พข": 10, "พง": 10, "พ8": 10, "ผย": 10, "ฟย": 10, "พg": 10, "wย": 10, "mย": 10,
    // ธ.ค. (Dec = 11)
    "sa": 11, "sn": 11, "sd": 11, "su": 11, "sh": 11, "s8": 11, "s9": 11, "s0": 11,
    "5n": 11, "5d": 11, "ba": 11, "bn": 11, "bc": 11, "bo": 11, "bd": 11,
    "ea": 11, "en": 11, "ec": 11, "eo": 11, "ed": 11,
    "3a": 11, "3n": 11, "3c": 11, "3o": 11, "3d": 11,
    "8a": 11, "8n": 11, "8c": 11, "8o": 11, "8d": 11,
    "za": 11, "zn": 11, "zc": 11, "zo": 11, "zd": 11,
    "ธด": 11, "ธต": 11, "ธก": 11, "รค": 11, "ชค": 11, "ซค": 11, "งค": 11,
    "ธa": 11, "ธc": 11, "ธn": 11, "ธo": 11, "ธd": 11,
    "sค": 11, "sด": 11, "sต": 11, "5ค": 11, "bค": 11, "eค": 11, "3ค": 11, "8ค": 11, "zค": 11
  };

  const monthUnion = MONTH_PATTERNS.map(p => p.re).join("|");
  const monthMatchers = MONTH_PATTERNS.map(p => ({
    mon: p.mon,
    rx: new RegExp("^(?:" + p.re + ")$", "i")
  }));

  function resolveMonthIndex(raw) {
    if (!raw) return -1;
    const trimmed = raw.trim();
    for (const item of monthMatchers) {
      if (item.rx.test(trimmed)) return item.mon;
    }
    return -1;
  }

  function parseTime(timeStr, ampm) {
    if (!timeStr) return { h: 0, m: 0, s: 0 };
    const parts = timeStr.split(":").map(n => parseInt(n, 10));
    let h = parts[0] || 0;
    const m = parts[1] || 0;
    const s = parts[2] || 0;
    if (ampm) {
      const p = ampm.toUpperCase().trim();
      if (p === "PM" && h < 12) h += 12;
      else if (p === "AM" && h === 12) h = 0;
    }
    return { h, m, s };
  }

  function findAnyTime(str) {
    const m12 = str.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\b/i);
    if (m12) {
      return parseTime(m12[1] + ":" + m12[2] + (m12[3] ? ":" + m12[3] : ""), m12[4]);
    }
    const m24 = str.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\s*(?:น\.?)?/);
    if (m24) {
      return parseTime(m24[1] + ":" + m24[2] + (m24[3] ? ":" + m24[3] : ""));
    }
    const mDot = str.match(/\b([01]?\d|2[0-3])\.([0-5]\d)\s*น\.?/);
    if (mDot) {
      return parseTime(mDot[1] + ":" + mDot[2]);
    }
    const mScbRefTime = str.match(/(?:เลขที่อ้างอิง\s*1|Ref(?:erence)?\s*1)[^\d\n]{0,10}2[4-9](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])([01]\d)([0-5]\d)([0-5]\d)\d{6,12}/i);
    if (mScbRefTime) {
      return { h: parseInt(mScbRefTime[1], 10), m: parseInt(mScbRefTime[2], 10), s: parseInt(mScbRefTime[3], 10) };
    }
    return { h: 0, m: 0, s: 0 };
  }

  function buildClampedISO(yr, mon, day, timeObj) {
    const d = clampFutureSlipDate(new Date(yr, mon, day, timeObj.h, timeObj.m, timeObj.s));
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }

  // Pass 1: วัน + ชื่อเดือน (ไทย/อังกฤษ) + ปี (2 หรือ 4 หลัก) [+ เวลา]
  // ให้คะแนนบรรทัดที่มีเวลาติดมาด้วย หรืออยู่ใกล้คำว่า "วันที่ทำรายการ / วันที่" สูงสุด
  const pWithYear = new RegExp(
    "(?:^|[^\\dA-Za-z])(0?[1-9]|[12]\\d|3[01])\\s*(" + monthUnion + ")(?![ก-๙a-zA-Z])\\s*(25\\d{2}|20\\d{2}|\\d{2})(?!\\d)(?:[^\\d\\n]*[–\\-]?\\s*(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*(AM|PM|น\\.?)?)?",
    "gi"
  );
  const yearMatches = [...text.matchAll(pWithYear)];
  if (yearMatches.length > 0) {
    let best = yearMatches[0];
    let bestScore = -1;
    for (const m of yearMatches) {
      let score = 0;
      if (m[4] && m[5]) score += 4;
      if (m[3] && m[3].length === 4) score += 2;
      const prefixCtx = text.substring(Math.max(0, m.index - 40), m.index);
      if (/(วันที่ทำรายการ|วันที่โอน|วันที่ชำระ|เวลาที่ทำรายการ|วันที่|Transaction\s*date|Transfer\s*date|Payment\s*date|Paid\s*on|Date(?:\s*(?:and|&|\/)\s*Time)?)/i.test(prefixCtx)) score += 3;
      if (score > bestScore) {
        bestScore = score;
        best = m;
      }
    }
    const mon = resolveMonthIndex(best[2]);
    if (mon !== -1) {
      const day = parseInt(best[1], 10);
      const yr = normalizeYear(best[3]);
      const timeObj = (best[4] && best[5])
        ? parseTime(best[4] + ":" + best[5] + (best[6] ? ":" + best[6] : ""), best[7])
        : findAnyTime(text);
      return buildClampedISO(yr, mon, day, timeObj);
    }
  }

  // Pass 2: รูปแบบตัวเลข DD/MM/YYYY หรือ DD-MM-YYYY (ป้องกันชนเลขบัญชีที่ถูก mask)
  const m2 = text.match(/(?:^|[^\dX\*\/\-])(0?[1-9]|[12]\d|3[01])[\/\-\.](0?[1-9]|1[0-2])[\/\-\.](25\d{2}|20\d{2}|\d{2})(?![\d\-])(?:[^\d\n]*[–\-]?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM|น\.?)?)?/i);
  if (m2) {
    const yr = normalizeYear(m2[3]);
    const mon = parseInt(m2[2], 10) - 1;
    const day = parseInt(m2[1], 10);
    const timeObj = (m2[4] && m2[5])
      ? parseTime(m2[4] + ":" + m2[5] + (m2[6] ? ":" + m2[6] : ""), m2[7])
      : findAnyTime(text);
    return buildClampedISO(yr, mon, day, timeObj);
  }

  const refDate = extractDateFromRef(text, explicitRef);

  // Pass 3: กู้คืนวันที่จาก YYYYMMDD ในรหัสอ้างอิง / BOT Mini-QR (เช่น C20261116... หรือ 20221102...) คู่กับเวลาบนสลิป
  // ให้สิทธิ์ก่อนข้อความ OCR ที่เดือนเพี้ยน เพื่อไม่ให้ OCR อ่านเพี้ยน (เช่น "16 W.8. 2569") มาทับวันที่จริงจาก QR/Ref
  if (refDate) {
    const timeObj = findAnyTime(text);
    return buildClampedISO(refDate.yr, refDate.mon, refDate.day, timeObj);
  }

  // Pass 3.5: รูปแบบ DD/MM ไม่มีปี (เช่น UOB LINE "วันที่ 06/12" หรือ "on 06/12")
  const mYearlessSlash = text.match(/(?:วันที่|on|at)\s*(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])(?![\/\-\.\d])/i);
  if (mYearlessSlash) {
    const day = parseInt(mYearlessSlash[1], 10);
    const mon = parseInt(mYearlessSlash[2], 10) - 1;
    const yr = new Date().getFullYear();
    const timeObj = findAnyTime(text);
    return buildClampedISO(yr, mon, day, timeObj);
  }

  // Pass 4: กู้คืนบรรทัดวันที่เมื่อ Shortcut OCR อ่านตัวย่อเดือนไทยเพี้ยน (เช่น "02 W.g.2565-11:34", "16 W.8. 2569-14:07", "01 S.A.2569 -20:45", "01 s.n. 69, 21:19")
  // ป้องกันขอบหน้าไม่ให้จับเลขหลังจุด เช่น ".8." ใน "W.8." เป็นวันที่ 8
  const pGarbled = /(?:^|[^\dA-Za-z\.\/\-])(0?[1-9]|[12]\d|3[01])\s*((?:[A-Za-zก-๙]|[0-9]\.)[A-Za-z0-9ก-๙\.\s]{0,9}?)\s*(25\d{2}|20\d{2}|\d{2})(?!\d)(?:[^\d\n]*[–\-,\s]\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM|น\.?)?)?/gi;
  const garbledMatches = [...text.matchAll(pGarbled)];
  if (garbledMatches.length > 0) {
    let bestGarbled = null;
    let bestGarbledMon = -1;
    let bestGarbledScore = -1;
    for (const m of garbledMatches) {
      if (/\s\d/.test(m[2])) continue;
      const cleanToken = m[2].toLowerCase().replace(/[^a-z0-9ก-๙]/g, "");
      const resolvedMon = (OCR_GARBLED_MONTH_MAP[cleanToken] !== undefined) ? OCR_GARBLED_MONTH_MAP[cleanToken] : -1;
      if (resolvedMon === -1) continue;
      let score = 0;
      if (m[4] && m[5]) score += 4;
      if (m[3] && m[3].length === 4) score += 2;
      const prefixCtx = text.substring(Math.max(0, m.index - 40), m.index);
      if (/(วันที่ทำรายการ|วันที่โอน|วันที่ชำระ|เวลาที่ทำรายการ|วันที่|Transaction\s*date|Transfer\s*date|Payment\s*date|Paid\s*on|Date(?:\s*(?:and|&|\/)\s*Time)?)/i.test(prefixCtx)) score += 3;
      if (score > bestGarbledScore) {
        bestGarbledScore = score;
        bestGarbled = m;
        bestGarbledMon = resolvedMon;
      }
    }
    if (bestGarbled && bestGarbledMon !== -1) {
      const day = parseInt(bestGarbled[1], 10);
      const yr = normalizeYear(bestGarbled[3]);
      const timeObj = (bestGarbled[4] && bestGarbled[5])
        ? parseTime(bestGarbled[4] + ":" + bestGarbled[5] + (bestGarbled[6] ? ":" + bestGarbled[6] : ""), bestGarbled[7])
        : findAnyTime(text);
      return buildClampedISO(yr, bestGarbledMon, day, timeObj);
    }
  }

  // Pass 5: รูปแบบไม่มีเลขปี (เช่น SMS บัตรเครดิต "08 พ.ย. 15:37")
  const pYearless = new RegExp(
    "(?:^|[^\\dA-Za-z])(0?[1-9]|[12]\\d|3[01])\\s*(" + monthUnion + ")(?![ก-๙a-zA-Z0-9])(?:[^\\d\\n]*[–\\-]?\\s*(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*(AM|PM|น\\.?)?)?",
    "i"
  );
  const mYearless = text.match(pYearless);
  if (mYearless) {
    const mon = resolveMonthIndex(mYearless[2]);
    if (mon !== -1) {
      const day = parseInt(mYearless[1], 10);
      const yr = new Date().getFullYear();
      const timeObj = (mYearless[3] && mYearless[4])
        ? parseTime(mYearless[3] + ":" + mYearless[4] + (mYearless[5] ? ":" + mYearless[5] : ""), mYearless[6])
        : findAnyTime(text);
      return buildClampedISO(yr, mon, day, timeObj);
    }
  }

  return new Date().toISOString();
}

// --------------------------------------------------------
// 3. BOT Slip Verify Mini-QR TLV (29 Banks), Shared PromptPay QR & SMS Parsers
// --------------------------------------------------------

const BANK_CODE_MAP = {
  // 13 Thai Commercial Banks
  "002": "BBL",
  "004": "KBANK",
  "006": "KTB",
  "011": "TTB",
  "014": "SCB",
  "022": "CIMBT",
  "024": "UOBT",
  "025": "BAY",
  "067": "TISCO",
  "069": "KKP",
  "070": "ICBCT",
  "071": "TCD",
  "073": "LHBANK",
  // 6 Specialized Financial Institutions (SFIs)
  "030": "GSB",
  "033": "GHB",
  "034": "BAAC",
  "035": "EXIM",
  "066": "ISBT",
  "098": "SME",
  // 9 Foreign Commercial Bank Branches
  "008": "JPM",
  "009": "OCBC",
  "017": "CITI",
  "018": "SMBC",
  "020": "SCBT",
  "031": "HSBC",
  "032": "DB",
  "039": "MIZUHO",
  "045": "BNPP",
  "052": "BOC"
};

function crc16CcittFalse(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= (str.charCodeAt(i) & 0xFF) << 8;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF) : ((crc << 1) & 0xFFFF);
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function emvTlv(tag, val) {
  const s = String(val);
  return tag + String(s.length).padStart(2, "0") + s;
}

function cleanDigitsOnly(str) {
  return String(str || "").replace(/\D/g, "");
}

function isValidThaiNationalId(digits) {
  if (!/^\d{13}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(digits[i]) * (13 - i);
  const check = (11 - (sum % 11)) % 10;
  return check === Number(digits[12]);
}

function validatePromptPayId(raw) {
  const digits = cleanDigitsOnly(raw);
  if (!digits) return { valid: true, empty: true, type: null, digits: "", error: "" };
  if (digits.length === 10) {
    if (!/^0[689]\d{8}$/.test(digits)) {
      return { valid: false, empty: false, type: "mobile", digits: digits, error: "เบอร์มือถือต้องมี 10 หลัก และขึ้นต้นด้วย 06, 08 หรือ 09" };
    }
    return { valid: true, empty: false, type: "mobile", digits: digits, error: "" };
  }
  if (digits.length === 13) {
    if (!isValidThaiNationalId(digits)) {
      return { valid: false, empty: false, type: "nid", digits: digits, error: "เลขบัตรประชาชน 13 หลักไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง" };
    }
    return { valid: true, empty: false, type: "nid", digits: digits, error: "" };
  }
  return { valid: false, empty: false, type: null, digits: digits, error: "กรุณาใส่เบอร์มือถือ 10 หลัก หรือเลขบัตรประชาชน 13 หลัก" };
}

function formatPromptPayDisplay(digits, masked) {
  if (digits.length === 10) {
    if (masked) return digits.slice(0, 3) + "-xxx-" + digits.slice(6);
    return digits.slice(0, 3) + "-" + digits.slice(3, 6) + "-" + digits.slice(6);
  }
  if (digits.length === 13) {
    if (masked) return digits[0] + "-" + digits.slice(1, 5) + "-xxxxx-" + digits.slice(10, 12) + "-" + digits[12];
    return digits[0] + "-" + digits.slice(1, 5) + "-" + digits.slice(5, 10) + "-" + digits.slice(10, 12) + "-" + digits[12];
  }
  return digits;
}

function buildPromptPayPayload(rawId, amount) {
  const v = validatePromptPayId(rawId);
  if (!v.valid || v.empty) return null;
  const targetSubtag = (v.type === "mobile")
    ? emvTlv("01", "0066" + v.digits.slice(1))
    : emvTlv("02", v.digits);
  const merchantInfo = emvTlv("00", "A000000677010111") + targetSubtag;
  const numAmt = Number(amount);
  const hasAmount = !isNaN(numAmt) && numAmt > 0 && numAmt <= 99999999.99;

  let payload =
    emvTlv("00", "01") +
    emvTlv("01", hasAmount ? "12" : "11") +
    emvTlv("29", merchantInfo) +
    emvTlv("58", "TH") +
    emvTlv("53", "764");

  if (hasAmount) payload += emvTlv("54", numAmt.toFixed(2));
  payload += "6304";
  payload += crc16CcittFalse(payload);
  return payload;
}

function buildDevTipPromptPayPayload(amount) {
  const merchantInfo = emvTlv("00", "A000000677010111") + emvTlv("03", "140000659941996");
  const numAmt = Number(amount);
  const hasAmount = !isNaN(numAmt) && numAmt > 0 && numAmt <= 99999999.99;

  let payload =
    emvTlv("00", "01") +
    emvTlv("01", hasAmount ? "12" : "11") +
    emvTlv("29", merchantInfo) +
    emvTlv("58", "TH") +
    emvTlv("53", "764");

  if (hasAmount) payload += emvTlv("54", numAmt.toFixed(2));
  payload += "6304";
  payload += crc16CcittFalse(payload);
  return payload;
}

function encodeQrMatrix(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
    else bytes.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
  }

  const SPECS = [
    { ver: 4, blocks: 2, dataCw: 32, ecCw: 18 },
    { ver: 5, blocks: 2, dataCw: 43, ecCw: 24 },
    { ver: 6, blocks: 4, dataCw: 27, ecCw: 16 }
  ];
  const spec = SPECS.find(s => bytes.length + 2 <= s.blocks * s.dataCw) || SPECS[2];
  const totalDataCw = spec.blocks * spec.dataCw;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(4, 4);
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
  pushBits(0, Math.min(4, totalDataCw * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let w = 0;
    for (let j = 0; j < 8; j++) w = (w << 1) | bits[i + j];
    dataWords.push(w);
  }
  const padBytes = [0xEC, 0x11];
  let padIdx = 0;
  while (dataWords.length < totalDataCw) {
    dataWords.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    gfExp[i] = x;
    gfLog[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11D;
  }
  for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255];
  const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : gfExp[gfLog[a] + gfLog[b]];

  let gen = [1];
  for (let i = 0; i < spec.ecCw; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], gfExp[i]);
    }
    gen = next;
  }

  const rsRemainder = (block) => {
    const rem = new Array(spec.ecCw).fill(0);
    for (let k = 0; k < block.length; k++) {
      const factor = block[k] ^ rem.shift();
      rem.push(0);
      if (factor !== 0) {
        for (let j = 0; j < spec.ecCw; j++) rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  };

  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const blk = dataWords.slice(b * spec.dataCw, (b + 1) * spec.dataCw);
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk));
  }

  const finalWords = [];
  for (let i = 0; i < spec.dataCw; i++) {
    for (let b = 0; b < spec.blocks; b++) finalWords.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecCw; i++) {
    for (let b = 0; b < spec.blocks; b++) finalWords.push(ecBlocks[b][i]);
  }

  const size = spec.ver * 4 + 17;
  const mat = Array.from({ length: size }, () => new Array(size).fill(0));
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    mat[r][c] = dark ? 1 : 0;
    isFunc[r][c] = true;
  };

  const placeFinder = (top, left) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setFunc(top + r, left + c, inOuter && (onBorder || inInner));
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  const ac = size - 7;
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      setFunc(ac + r, ac + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
    }
  }

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  setFunc(size - 8, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
  }

  const allBits = [];
  for (let i = 0; i < finalWords.length; i++) {
    for (let b = 7; b >= 0; b--) allBits.push((finalWords[i] >>> b) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? (size - 1 - vert) : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) mat[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
      }
    }
    upward = !upward;
  }

  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
    (r, c) => (((r * c) % 2 + (r * c) % 3) % 2) === 0,
    (r, c) => (((r + c) % 2 + (r * c) % 3) % 2) === 0
  ];

  const writeFormatBits = (grid, mask) => {
    const data = (0 << 3) | mask;
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= (0x537 << (i - 10));
    }
    const fmt = ((data << 10) | rem) ^ 0x5412;
    const bit = (i) => (fmt >>> i) & 1;

    for (let i = 0; i <= 5; i++) grid[i][8] = bit(i);
    grid[7][8] = bit(6);
    grid[8][8] = bit(7);
    grid[8][7] = bit(8);
    for (let i = 9; i < 15; i++) grid[8][14 - i] = bit(i);

    for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) grid[size - 15 + i][8] = bit(i);
  };

  const scorePenalty = (grid) => {
    let score = 0;
    for (let r = 0; r < size; r++) {
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r][c] === grid[r][c - 1]) {
          runLen++;
          if (runLen === 5) score += 3;
          else if (runLen > 5) score += 1;
        } else runLen = 1;
      }
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (grid[r][c] === grid[r - 1][c]) {
          runLen++;
          if (runLen === 5) score += 3;
          else if (runLen > 5) score += 1;
        } else runLen = 1;
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
      }
    }
    return score;
  };

  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = mat.map((row, r) => row.map((v, c) => (!isFunc[r][c] && maskFns[m](r, c)) ? (v ^ 1) : v));
    writeFormatBits(candidate, m);
    const sc = scorePenalty(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestGrid = candidate;
    }
  }
  return bestGrid;
}

// ถอดรหัสโครงสร้าง TLV (Tag 2 หลัก + Length 2 หลัก + Value)
function parseTlvMap(buf) {
  if (!buf || buf.length < 4) return null;
  const out = {};
  let pos = 0;
  while (pos + 4 <= buf.length) {
    const tag = buf.slice(pos, pos + 2);
    const lenStr = buf.slice(pos + 2, pos + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) return null;
    const len = parseInt(lenStr, 10);
    if (pos + 4 + len > buf.length) return null;
    out[tag] = buf.slice(pos + 4, pos + 4 + len);
    pos += 4 + len;
  }
  return pos === buf.length ? out : null;
}

// ถอดรหัส BOT Slip Verify Mini-QR (Tag 00 Nested TLV: 00=000001, 01=BankCode, 02=TransRef + Tag 51=TH + Tag 91=CRC16)
function decodeSingleMiniQrCandidate(str) {
  if (!str) return null;
  const startMatch = str.match(/00\d{2}0006000001/);
  if (!startMatch) return null;

  const startIdx = startMatch.index;
  let pos = startIdx;
  const topTags = {};

  while (pos + 4 <= str.length) {
    const tag = str.slice(pos, pos + 2);
    const lenStr = str.slice(pos + 2, pos + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) break;
    const len = parseInt(lenStr, 10);
    if (pos + 4 + len > str.length) break;
    const val = str.slice(pos + 4, pos + 4 + len);
    topTags[tag] = val;
    pos += 4 + len;
    if (tag === "91") {
      const fullPayload = str.slice(startIdx, pos);
      const subTags = parseTlvMap(topTags["00"]);
      if (subTags && subTags["00"] === "000001" && subTags["01"]) {
        const expectedCrc = crc16CcittFalse(fullPayload.slice(0, -4));
        const crcValid = (expectedCrc === String(val).toUpperCase());
        const bankCode = subTags["01"];
        const bank = BANK_CODE_MAP[bankCode] || ("BANK-" + bankCode);
        const ref = subTags["02"] ? subTags["02"].trim() : null;
        return {
          rawPayload: fullPayload,
          bankCode,
          bank,
          ref,
          country: topTags["51"] || "TH",
          crcValid
        };
      }
      break;
    }
  }

  // Fallback กรณี QR String ถูกตัดท้ายก่อนถึง Tag 91 แต่โครงสร้าง Tag 00 สมบูรณ์
  const rootLenStr = str.slice(startIdx + 2, startIdx + 4);
  if (/^\d{2}$/.test(rootLenStr)) {
    const rootLen = parseInt(rootLenStr, 10);
    if (startIdx + 4 + rootLen <= str.length) {
      const rootVal = str.slice(startIdx + 4, startIdx + 4 + rootLen);
      const subTags = parseTlvMap(rootVal);
      if (subTags && subTags["00"] === "000001" && subTags["01"]) {
        const bankCode = subTags["01"];
        return {
          rawPayload: str.slice(startIdx, startIdx + 4 + rootLen),
          bankCode,
          bank: BANK_CODE_MAP[bankCode] || ("BANK-" + bankCode),
          ref: subTags["02"] ? subTags["02"].trim() : null,
          country: "TH",
          crcValid: false
        };
      }
    }
  }
  return null;
}

function parseSlipVerifyMiniQr(text) {
  if (!text) return null;
  const rawLines = text.split(/\r?\n/);

  // 1) ให้ความสำคัญกับบรรทัดแรกสุดก่อน (ตามสถาปัตยกรรม v6.9: บรรทัดแรก = QR String, บรรทัดถัดไป = OCR)
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    const compact = /^00\d{2}\s*0006000001/.test(trimmed) ? trimmed.replace(/\s+/g, "") : trimmed;
    const decoded = decodeSingleMiniQrCandidate(compact);
    if (decoded && decoded.crcValid) {
      return { ...decoded, lineIndex: i };
    }
    if (decoded) {
      return { ...decoded, lineIndex: i };
    }
  }

  // 2) กรณี QR String ปนอยู่ในบรรทัดเดียวกับข้อความอื่น
  const inlineDecoded = decodeSingleMiniQrCandidate(text);
  if (inlineDecoded) {
    return { ...inlineDecoded, lineIndex: -1 };
  }
  return null;
}

// แยกบรรทัด Mini-QR ออกจากข้อความ OCR เพื่อป้องกันตัวเลขยาวใน QR ไปกวนการดึงยอดเงินหรือเลขบัญชี
function splitQrAndOcrText(rawText) {
  if (!rawText) return { qrInfo: null, ocrText: "" };
  const qrInfo = parseSlipVerifyMiniQr(rawText);
  if (!qrInfo) return { qrInfo: null, ocrText: rawText };

  const lines = rawText.split(/\r?\n/);
  const cleanedLines = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const compact = line.trim().replace(/\s+/g, "");
    if (i === qrInfo.lineIndex && compact === qrInfo.rawPayload) {
      continue;
    }
    if (qrInfo.rawPayload && line.includes(qrInfo.rawPayload)) {
      const rest = line.replace(qrInfo.rawPayload, "").trim();
      if (rest) cleanedLines.push(rest);
      continue;
    }
    cleanedLines.push(line);
  }
  return { qrInfo, ocrText: cleanedLines.join("\n").trim() };
}

function detectBankFromQR(text) {
  if (!text) return null;
  const miniQr = parseSlipVerifyMiniQr(text);
  if (miniQr && miniQr.bank) return miniQr.bank;

  const qrTag01 = text.match(/00060000010103(\d{3})/) || text.match(/0103(002|004|006|011|014|022|024|025|030|033|034|035|066|067|069|070|071|073|098)/);
  if (qrTag01 && BANK_CODE_MAP[qrTag01[1]]) return BANK_CODE_MAP[qrTag01[1]];
  return null;
}

function extractRefId(text) {
  if (!text) return null;
  const miniQr = parseSlipVerifyMiniQr(text);
  if (miniQr && miniQr.ref) return miniQr.ref;

  const qrRefMatch = text.match(/0103\d{3}02(\d{2})([A-Za-z0-9\-_]+)/);
  if (qrRefMatch) {
    const len = parseInt(qrRefMatch[1], 10);
    const candidate = qrRefMatch[2];
    if (candidate.length >= len) return candidate.substring(0, len);
  }
  const match = text.match(/(?:รหัสอ้างอิง|เลขที่รายการ|เลขที่อ้างอิง|เลขอ้างอิง|หมายเลขอ้างอิง|Order\s*(?:ID|No)?\.?|Transaction\s*(?:ID|Ref|No)?\.?|Trans\.?\s*(?:ID|Ref|No)?\.?|Reference(?:\s*(?:ID|No))?\.?|Bank\s*Ref(?:erence)?\.?|Receipt\s*(?:ID|No)?\.?|Slip\s*(?:ID|No)?\.?|Ref\s*(?:ID|No)?\.?)[\s\:\-]*(?:(?:สแกน|ตรวจสอบสลิป)\s+)*([A-Za-z0-9\-_]{8,40})/i);
  return match ? match[1].trim() : null;
}

function detectBank(text, qrInfo) {
  if (text && /เป๋าต[ั้]?ง|pao[tłl]ang/i.test(text) && (!qrInfo || !qrInfo.bank || qrInfo.bank === "KTB")) {
    return "PAOTANG";
  }
  if (qrInfo && qrInfo.bank) return qrInfo.bank;
  const qrBank = detectBankFromQR(text);
  if (qrBank) return qrBank;
  if (!text) return "OTHER";

  let issuerSection = text;
  const fromMatch = text.match(/(?:^|\n)\s*จาก(?:\s*[:\-])?(?:\s|\n|$)/i);
  const toMatch = text.match(/(?:^|\n)\s*(?:ไปยัง|ไปที่|ผู้รับโอน|จ่ายให้|ชำระให้|pay\s*to\b|paid\s*to\b|to\s*:)/i);
  if (fromMatch && toMatch && toMatch.index < fromMatch.index) {
    // สลิปที่วาง "ไปยัง" ไว้ด้านบน และ "จาก" ไว้ด้านล่าง (เช่น CLICX)
    issuerSection = text.slice(fromMatch.index);
  } else {
    const toSplit = text.split(/(?:ไปยัง|ไปที่|ผู้รับโอน|จ่ายให้|ชำระให้|pay\s*to\b|paid\s*to\b|to\s*:)/i);
    if (toSplit.length > 1) {
      issuerSection = toSplit[0];
    }
  }

  function matchBank(s) {
    if (/เป๋าต[ั้]?ง|pao[tłl]ang/i.test(s)) return "PAOTANG";
    if (/truemoney|ทรูมันนี่/i.test(s)) return "TRUEMONEY";
    if (/คลิกซ์|clicx/i.test(s)) return "CLICX";
    const sNoWallet = s.replace(/k\s*plus\s*wallet/gi, " ");
    if (/make\s*by\s*kbank|กสิกร|kbank|kasikorn|k\s*plus|k\+/i.test(sNoWallet)) return "KBANK";
    const sNoShop = s.replace(/กรุงศรีมั่งมี(?:ช[้้อ]ป)?/gi, " ");
    if (/kept|กรุงศรี|bay|krungsri/i.test(sNoShop)) return "BAY";
    if (/ไทยพาณิชย์|scb|easy/i.test(s)) return "SCB";
    if (/กรุงไทย|krungthai|next/i.test(s)) return "KTB";
    if (/กรุงเทพ|bangkok\s*bank|bualuang|bbl/i.test(s)) return "BBL";
    if (/ทหารไทย|ทีเอ็มบีธนชาต|ttb|tmb/i.test(s)) return "TTB";
    if (/uob|tmrw|ยูโอบี|united\s*overseas\s*bank/i.test(s)) return "UOB";
    if (/ออมสิน|gsb|mymo/i.test(s)) return "GSB";
    if (/dime|เกียรตินาคิน|kkp/i.test(s)) return "KKP";
    if (/ซีไอเอ็มบี|cimb/i.test(s)) return "CIMBT";
    if (/ทิสโก้|tisco/i.test(s)) return "TISCO";
    if (/แลนด์\s*แอนด์\s*เฮ้าส์|lh\s*bank|lhbank/i.test(s)) return "LHBANK";
    if (/ธ\.?\s*ก\.?\s*ส\.?|baac/i.test(s)) return "BAAC";
    if (/อาคารสงเคราะห์|ธอส|ghb/i.test(s)) return "GHB";
    // เอกลักษณ์เลขบัญชีที่ถูก mask ของ SCB EASY (xxx-xxx123-4) กรณี OCR อ่านโลโก้ SCB ด้านบนไม่ออก
    if (/\b[xX]{3}-[xX]{3}\d{3}-\d\b/.test(s)) return "SCB";
    return null;
  }

  const b1 = matchBank(issuerSection);
  if (b1) return b1;
  const b2 = matchBank(text);
  if (b2) return b2;
  return "OTHER";
}

const INVEST_CATEGORY = "📈 ลงทุน";
const SELF_TRANSFER_CATEGORY = "🔄 โอนตัวเอง";

function normalizePersonNameForSim(name) {
  if (!name || typeof name !== "string") return "";
  let s = name.trim();
  s = s.replace(/^(?:นาย|นางสาว|นาง|น\.ส\.|ด\.ช\.|ด\.ญ\.|mr\.?|mrs\.?|ms\.?|miss|dr\.?)\s*/i, "");
  s = s.replace(/[\*\•●\.]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  return s;
}

function computeNameSimilarityScore(a, b) {
  const na = normalizePersonNameForSim(a);
  const nb = normalizePersonNameForSim(b);
  if (!na || !nb || na.length < 2 || nb.length < 2) return 0;
  const hasThaiA = /[ก-๙]/.test(na), hasThaiB = /[ก-๙]/.test(nb);
  if (hasThaiA !== hasThaiB) return 0;
  if (na === nb) return 1;

  const ta = na.split(" ").filter(Boolean);
  const tb = nb.split(" ").filter(Boolean);
  if (ta[0] && tb[0] && ta[0] === tb[0] && ta[0].length >= 2) {
    if (ta.length === 1 || tb.length === 1) return 0.9;
    const la = ta[1], lb = tb[1];
    if (la === lb) return 0.98;
    const stripV = (w) => w.replace(/^[เแโใไ]/, "");
    if ((la.length <= 2 && (lb.startsWith(la) || stripV(lb).startsWith(la))) || (lb.length <= 2 && (la.startsWith(lb) || stripV(la).startsWith(lb)))) return 0.92;
  }

  if (na.length < 4 || nb.length < 4) return 0;
  const bigrams = (str) => {
    const map = new Map();
    const compact = str.replace(/\s+/g, "");
    for (let i = 0; i < compact.length - 1; i++) {
      const bg = compact.slice(i, i + 2);
      map.set(bg, (map.get(bg) || 0) + 1);
    }
    return { map, len: Math.max(0, compact.length - 1) };
  };
  const ba = bigrams(na), bb = bigrams(nb);
  if (!ba.len || !bb.len) return 0;
  let inter = 0;
  for (const [k, cnt] of ba.map.entries()) {
    if (bb.map.has(k)) inter += Math.min(cnt, bb.map.get(k));
  }
  const dice = (2 * inter) / (ba.len + bb.len);
  return (ta[0] === tb[0]) ? dice : Math.min(0.84, dice);
}

function extractSenderNameCandidate(text, rawReceiver) {
  if (!text) return "";
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const fromIdx = lines.findIndex(l => /^(?:จาก|From)(?:\s*[:\-])?$/i.test(l) || /^จาก\s+/i.test(l));
  if (fromIdx !== -1) {
    const sameLine = lines[fromIdx].replace(/^(?:จาก|From)\s*[:\-]?\s*/i, "").trim();
    if (sameLine && !isNoiseReceiverCandidate(sameLine) && !isMaskedAccountNumber(sameLine)) {
      return cleanReceiverName(sameLine);
    }
    for (let i = fromIdx + 1; i < Math.min(fromIdx + 6, lines.length); i++) {
      const cand = lines[i];
      if (/^(?:ไปยัง|ไปที่|To(?:\s*[:\-])?$|จำนวน|Amount|ค่าธรรมเนียม|Fee)/i.test(cand)) break;
      if (isMaskedAccountNumber(cand)) continue;
      if (/^(?:ธนาคาร|ธ\.|กรุงไทย|กสิกรไทย|ไทยพาณิชย์|กรุงเทพ|คลิกซ์|Bangkok\s*Bank)/i.test(cand)) continue;
      const cl = cleanReceiverName(cand);
      if (cl && !isNoiseReceiverCandidate(cl)) return cl;
    }
  }
  const names = text.match(/(?:นาย|นางสาว|นาง|น\.ส\.|MR\.|MRS\.|MS\.)\s*[^\r\n]+/gi);
  if (names && names.length >= 1) {
    const first = cleanReceiverName(names[0]);
    if (first && first !== rawReceiver && !isNoiseReceiverCandidate(first)) return first;
  }
  return "";
}

function isSelfTransferByName(text, rawReceiver) {
  if (!rawReceiver || rawReceiver === "ไม่ทราบชื่อผู้รับ") return false;
  const sender = extractSenderNameCandidate(text, rawReceiver);
  if (!sender) return false;
  return computeNameSimilarityScore(sender, rawReceiver) >= 0.85;
}

function autoCategorize(receiver) {
  if (!receiver || receiver === "ไม่ทราบชื่อผู้รับ") return "📦 ทั่วไป";
  const r = receiver.toLowerCase();
  if (/(dime|innovestx|invx|finnomena|finomena|streaming|settrade|liberator|webull|bitkub|binance|orbix|stashaway|jitta|gold\s*now|ฮั่วเซ่งเฮง|huasengheng|แม่ทองสุก|mts\s*gold|ออสสิริส|ausiris|ylg|ทองคำ|หลักทรัพย์|บล\.|บลจ\.|กองทุน|scbam|kasset|ktam|bblam|ksfam|tiscoasset|uobam|lhfund|สลากออมสิน|สลากธกส|พันธบัตร|หุ้นกู้|สหกรณ์|ออมหุ้น|\bdca\b|ลงทุน|invest)/i.test(r)) return INVEST_CATEGORY;
  if (/(7-eleven|7-11|seven\s*eleven|\bseven\b|เซเว่น|ซีพี\s*ออลล์|cp\s*all|cpall|cj\s*more|cj\s*express|ซี\.?\s*เจ\.?|lawson|family\s*mart|tops\s*daily|ท็อปส์\s*เดลี่|mini\s*big\s*c|มินิบิ๊กซี|มินิมาร์ท|สะดวกซื้อ)/i.test(r)) return "🏪 สะดวกซื้อ";
  if (/(food|grabfood|lineman|shopeefood|cafe|coffee|kohi|amazon|starbucks|kfc|mcdonald|mk|barbq|ชาตรามือ|สุกี้|ก๋วยเตี๋ยว|เตี๋ยว|ข้าว|อาหาร|เบเกอรี่|หมูกระทะ|ชาบู|after\s*you|สเต็ก|ครัว|เบอร์เกอร์|พิซซ่า|กาแฟ|ชานม|น้ำเต้าหู้|เต้าหู้|ขนม|ของหวาน|ลูกชิ้น|ส้มตำ|ยำ|pizza|bakery|restaurant)/i.test(r)) return "🍔 อาหาร";
  if (/(ptt|bcp|shell|caltex|bangchak|esso|bts|mrt|expressway|การทางพิเศษ|ทางด่วน|ทางหลวง|m-flow|เอ็มโฟร|grab\s*taxi|bolt|น้ำมัน|ปั๊ม|\bev\b|charge|แท็กซี่|วินมอไซค์|วินมอเตอร์ไซค์|ค่าวิน|พี่วิน)/i.test(r)) return "🚗 เดินทาง";
  if (/(hotel|agoda|booking|airbnb|traveloka|trip\.com|โรงแรม|รีสอร์ท|การบินไทย|airasia|nokair|bangkok\s*air|vietjet|ตั๋วเครื่องบิน|ท่องเที่ยว)/i.test(r)) return "✈️ ท่องเที่ยว";
  if (/(cinema|major|sf|netflix|spotify|youtube|steam|playstation|สลาก|ลอตเตอรี่|หวย)/i.test(r)) return "🎬 บันเทิง";
  if (/(tops|ท็อปส์|lotus|โลตัส|big\s*c|บิ๊กซี|central|เซ็นทรัล|robinson|โรบินสัน|shopee|lazada|tiktok\s*shop|makro|แม็คโคร|watsons|วัตสัน|boots|uniqlo|ยูนิโคล่|ikea|อิเกีย|dohome|ดูโฮม|homepro|โฮมโปร|supermarket|ซูเปอร์มาร์เก็ต|ซุปเปอร์มาร์เก็ต|ร้านค้า|shop|store|mall)/i.test(r)) return "🛒 ช้อปปิ้ง";
  if (/(mea|pea|mwa|pwa|ais|true|dtac|nt|การไฟฟ|การประปา|เน็ต|ประกัน|ค่าไฟ|ค่าน้ำ|ค่าโทรศัพท์|bill|payment|loan|สินเชื่อ|เงินกู้|งวด|ทรู|เอไอเอส|อลิอันซ์|เมืองไทย)/i.test(r)) return "💡 บิล";
  if (/(วัด|ทำบุญ|บริจาค|มูลนิธิ|\bwat\b|temple|donation|charity|สภากาชาด|โรงพยาบาลสงฆ์)/i.test(r)) return "🙏 ทำบุญ";
  if (/(โรงพยาบาล|คลินิก|clinic|hospital|ยา|pharmacy|เภสัช|หมอ)/i.test(r)) return "💊 สุขภาพ";
  return "📦 ทั่วไป";
}

function isIgnoredParenContent(inner) {
  const t = (inner || "").trim();
  if (t.length < 2 || !/[ก-๙a-zA-Z]{2,}/.test(t)) return true;
  if (/^[\dxX\*\-\s#\/\.]+$/.test(t)) return true;
  if (/^(?:km\.?|กม\.?)\s*\d+(?:\.\d+)?$/i.test(t)) return true;
  if (/^(?:มหาชน|บมจ\.?|จำกัด|บจก\.?|หจก\.?|สำนักงานใหญ่|สนญ\.?|head\s*office|hq|ประเทศไทย|thailand|ไทย|public(?:\s*company(?:\s*limited)?)?|co\.?,?\s*ltd\.?|corp\.?|inc\.?|สาขา(?:\s|$).*|branch(?:\s|$).*|scb|ktb|kbank|bbl|ttb|tmb|bay|gsb|uob|kkp|baac|tisco|lhbank|promptpay|พร้อมเพย์|รหัสพร้อมเพย์|ออมทรัพย์|กระแสรายวัน|wallet|ewallet|e-wallet|qr|qr\s*by\s*[a-z]+|by\s*(?:ttb|scb|kbank|ktb|bbl|bay|gsb|uob|kma))$/i.test(t)) {
    return true;
  }
  return false;
}

function extractParenthesizedMerchant(str) {
  if (!str) return null;
  // 1. วงเล็บเปิด-ปิดครบ (...) รองรับทั้งวงเล็บปกติและ fullwidth （...）
  const closedMatches = [...str.matchAll(/[\(\uff08]([^\(\)\uff08\uff09\r\n]{2,80})[\)\uff09]/g)];
  for (const m of closedMatches) {
    const inner = m[1].trim();
    if (!isIgnoredParenContent(inner)) {
      return inner;
    }
  }
  // 2. กรณี OCR ตกวงเล็บปิดท้ายบรรทัด เช่น "LinePay(น้ำเต้าหู้ปูปลา แฟชั่น"
  const unclosed = str.match(/[\(\uff08]([^\(\)\uff08\uff09\r\n]{2,80})$/);
  if (unclosed) {
    const inner = unclosed[1].trim();
    if (!isIgnoredParenContent(inner)) {
      return inner;
    }
  }
  return null;
}

function cleanReceiverName(str) {
  if (!str) return "";
  let s = str.trim();
  s = s.replace(/^(?:Pay\s*to\b|Paid\s*to\b|ไปยัง|ไปที่|โอนไปยัง|ผู้รับโอน|ผู้รับเงิน|เข้าบัญชี|จ่ายให้|ชำระเงินให้|ชำระให้|ถึง|To\b|บัญชี|:|\-|\s)+/i, "").trim();

  // หากมีชื่อร้านจริงอยู่ในวงเล็บ เช่น LinePay(น้ำเต้าหู้ปูปลา แฟชั่น) หรือ ถุงเงิน (ชื่อร้าน) ให้ดึงชื่อในวงเล็บมาใช้
  const parenShop = extractParenthesizedMerchant(s);
  if (parenShop) {
    s = parenShop;
  }

  // ลบวงเล็บแท็ก QR/Gateway ที่ตัดบรรทัด (เช่น "(QR", "(QR by ttb)") และวงเล็บรหัสบิลเลอร์/เลขบัญชี
  s = s.replace(/[\(\uff08]\s*(?:qr(?:\s*by\s*[a-z]+)?|by\s*(?:ttb|scb|kbank|ktb|bbl|bay|gsb|uob|kma))\s*[\)\uff09]?$/i, "").trim();
  s = s.replace(/\(\s*QR\s*$/i, "").trim();
  s = s.replace(/[\(\uff08]\s*[\dxX\*\-\s#]{4,}\s*[\)\uff09]?/g, "").trim();
  // ลบเลขบัญชีที่ถูก mask หรือเลขบัญชียาวท้ายชื่อ โดยไม่ตัดชื่อร้านที่มีเลข 4 หลักทั่วไป
  s = s.replace(/(?:\s+|^)(?:(?:กสิกรไทย|ไทยพาณิชย์|กรุงไทย|กรุงเทพ|คลิกซ์|ทหารไทย|กรุงศรี|ออมสิน|ทีเอ็มบีธนชาต|พร้อมเพย์)\s*)?[•●]{2,}[\d\s•●]*$/i, "").trim();
  s = s.replace(/(?:\s+|^)(?:[xX\*]+[\dxX\-\*]{2,}|\d{3}-\d-\d{5}-\d|\d[\d\-]{7,}).*$/i, "").trim();
  if (/^(ttb|kbank|scb|ktb|bbl|bay|gsb|uob|kkp|promptpay)\s*[\(\[\:\-]/i.test(s)) {
    s = s.replace(/^(ttb|kbank|scb|ktb|bbl|bay|gsb|uob|kkp|promptpay)\s*[\(\[\:\-]\s*/i, "").replace(/[\)\]]$/, "").trim();
  }
  s = s.replace(/\s*(รหัสพร้อมเพย์|พร้อมเพย์|หมายเลขพร้อมเพย์|PromptPay|เลขที่บัญชี|บัญชีปลายทาง).*$/i, "").trim();
  s = s.replace(/\s+(?:MY\s+PROMPT\s+QR|PROMPT\s*QR)$/i, "").trim();
  s = s.replace(/[\[\]\-\:\s]+$/, "").trim();
  if (!/\([^\)]*\)$/.test(s)) {
    s = s.replace(/[\(\)]+$/, "").trim();
  }
  if (/^LINE\s*Pay\s*Merchant$/i.test(s)) {
    s = "LINE Pay";
  }
  return s;
}

function isMaskedAccountNumber(l) {
  if (!l) return false;
  let s = l.trim().replace(/[×✕✖]/g, "x").replace(/[∙·]/g, "•");
  s = s.replace(/^(?:KBank|Kasikorn|SCB|KTB|BBL|TTB|BAY|GSB|UOB|UOBT|KKP|CIMBT|TISCO|LHBANK|BAAC|GHB|PromptPay|ธนาคาร[^\s]{2,20}|ธ\.?[^\s]{2,20}|กสิกรไทย|ไทยพาณิชย์|กรุงไทย|กรุงเทพ|ทหารไทย|กรุงศรี|ออมสิน|พร้อมเพย์)\s+/i, "").trim();
  if (/^\d{2,4}-\d-[A-Za-z\*\•●\d]{3,}(?:-\d)?$/.test(s)) return true;
  if (/^(?:[\dOo\*xX•●]+[\-\s]?)*[xX\*•●]{2,}[\dOoxX•●\*\-\s]*$/i.test(s)) return true;
  if (/^[OoxX•●\d\-\*\s]{6,28}$/.test(s) && (/[xX\*•●]{2,}/.test(s) || /(?:[xX]\-){2,}/.test(s))) return true;
  return false;
}

function isNoiseReceiverCandidate(str) {
  if (!str) return true;
  const s = str.trim();
  if (s.length < 2 || !/[ก-๙a-zA-Z]/.test(s)) return true;
  if (isMaskedAccountNumber(s)) return true;
  return /^(?:สแกน|แสกน|ตรวจสอบ|โอนแล้ว|เก็บให้ดีนะ|รายการสำเร็จ|ทำรายการสำเร็จ|โอนเงินสำเร็จ|จ่ายบิลสำเร็จ|เติมเงินสำเร็จ|ร่ำ|รวย|ร่ำรวย|มั่งมี|ศรีสุข|เฮง|เฮงๆ|ประเทศไทย|thailand|ไทย|K\+|K\s*PLUS|Krungsri|KTB|KBANK|SCB|BBL|TTB|BAY|GSB|UOB|KKP|CIMBT|TISCO|LHBANK|CLICX|คลิกซ์|Bangkok\s*Bank|Kasikorn\s*Bank|Krungthai\s*Bank|PromptPay|พร้อมเพย์|Paotang|เป๋าต[ั้]?ง|TrueMoney|ทรูมันนี่|จำนวน|ค่าธรรมเนียม|เลขอ้างอิง|รหัสอ้างอิง|หมายเลขอ้างอิง|เลขที่อ้างอิง|เลขที่รายการ|บันทึกช่วยจำ|โน้ตช่วยจำ|หมายเหตุ|โดย|จาก|ไปยัง|ไปที่|From|To|จากบัญชี|เข้าบัญชี|ธ\.?กสิกรไทย)$/i.test(s)
    || /^[\(\[]?(?:บมจ\.?|จำกัด|มหาชน[ก-๙]{0,4}|\(มหาชน\)[ก-๙]{0,4}|PCL|CO\.?,?\s*LTD\.?|COMPANY\s+LIMITED|LIMITED)[\)\]]?$/i.test(s)
    || /^(?:Hello\s*Kitty|My\s*Melody|Kuromi|Cinnamoroll|Pompompurin|Pochacco|Keroppi|Badtz[\-\s]*Maru|Sanrio|Doraemon|Snoopy|Peanuts|Disney|Mickey\s*Mouse|Minnie\s*Mouse|Winnie\s*the\s*Pooh|Butterbear|หมีเนย|Care\s*Bears?|LINE\s*Friends|Rilakkuma)$/i.test(s)
    || /©\s*['’]?\d{2}\s*(?:SANRIO|DISNEY|PEANUTS)/i.test(s)
    || /(?:สแกนเพื่อตรวจสอบ|แสกนเพื่อตรวจสอบ|สแกนตรวจสอบ|ตรวจสอบสลิป|ตรวจสอบสถาน|สถานะการจ่ายเงิน|สถานะการโอน|สแกนคิวอาร์โค้ด|คิวอาร์โค้ดนี้|เก็บให้ดีนะ|รับเงินผ่าน|ผู้รับเงินสามารถ)/i.test(s);
}

function resolveReceiverCandidate(lines, idx) {
  if (!lines || idx < 0 || idx >= lines.length) return "";
  const current = lines[idx];
  const directShop = extractParenthesizedMerchant(current);
  if (!directShop && idx + 1 < lines.length && /^[\(\uff08]/.test(lines[idx + 1])) {
    const nextParenShop = extractParenthesizedMerchant(lines[idx + 1]);
    if (nextParenShop) {
      return cleanReceiverName(nextParenShop);
    }
  }
  let base = cleanReceiverName(current);
  if (idx + 1 < lines.length) {
    const nextLine = lines[idx + 1].trim();
    if (/^(?:COMPANY\s+LIMITED|LIMITED|CO[.,]*\s*LTD\.?|PUBLIC\s+COMPANY\s+LIMITED|PCL|จำกัด(?:\s*\(มหาชน\))?)(?:\s+(?:MY\s+PROMPT\s+QR|PROMPT\s*QR))?$/i.test(nextLine)) {
      const cleanedSuffix = nextLine.replace(/\s+(?:MY\s+PROMPT\s+QR|PROMPT\s*QR)$/i, "").trim();
      base = (base + " " + cleanedSuffix).trim();
    }
  }
  return base;
}

function extractSlipMemo(text) {
  if (!text) return "";
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^(?:บันทึกช่วยจำ|โน้ตช่วยจำ|หมายเหตุ|ข้อความถึงผู้รับ|Memo|Note)\s*[:\-]?\s*(.*)$/i);
    if (m) {
      let candidate = (m[1] || "").trim();
      if (!candidate) {
        for (let k = i + 1; k < Math.min(i + 7, lines.length); k++) {
          const nxt = lines[k].trim();
          if (!nxt || nxt === "-") continue;
          if (/^(?:จำนวนเงิน|จำนวน|ยอดเงิน|ค่าธรรมเนียม|วันที่ทำรายการ|เวลาทำรายการ|รหัสอ้างอิง|เลขที่รายการ|หมายเลขอ้างอิง|เลขที่อ้างอิง|Fee|Amount|Date)\b/i.test(nxt)) continue;
          if (/^[\d,]+\.\d{2}\s*(?:บาท|บ\.|THB|TH[^\s]{1,4}|un+|unn|uาท)?$/i.test(nxt) || /^(?:฿|THB)\s*[\d,]+(?:\.\d{2})?$/i.test(nxt)) continue;
          if (/^\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}(?:\s*[–\-,\s]\s*\d{1,2}:\d{2})?/.test(nxt)) continue;
          if (/\d{1,2}\s*(?:ม\.?\s*ค\.?|ก\.?\s*พ\.?|มี\.?\s*ค\.?|เม\.?\s*ย\.?|พ\.?\s*ค\.?|มิ\.?\s*ย\.?|ก\.?\s*ค\.?|ส\.?\s*ค\.?|ก\.?\s*ย\.?|ต\.?\s*ค\.?|พ\.?\s*ย\.?|ธ\.?\s*ค\.?|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s*\d{2,4}/i.test(nxt)) continue;
          if (/^\d{1,2}\s*(?:[A-Za-zก-๙]|[0-9]\.)[A-Za-z0-9ก-๙\.\s]{0,9}?\s*(?:(?:25\d{2}|20\d{2})\b|\d{2}\s*[–\-,\s]+\s*\d{1,2}:\d{2})/.test(nxt)) continue;
          candidate = nxt;
          break;
        }
      }
      if (candidate && candidate !== "-" && !/(สแกน|ตรวจสอบ|qr\s*code|ค่าธรรมเนียม|เลขที่รายการ|รหัสอ้างอิง)/i.test(candidate)) {
        return candidate.substring(0, 80);
      }
    }
  }
  return "";
}

// ตรวจจับแจ้งเตือนเงินเข้า-ออกจากบัญชีธนาคาร (เช่น LINE Krungthai Connext, ttb touch: "มีเงิน...โอนเข้าบ/ช...เหลือ...")
// เพื่อไม่ให้นำมาบันทึกซ้ำหรือเข้าใจผิดว่าเป็นรายการบัตรเครดิต
function hasRealSlipMarkers(text) {
  if (!text) return false;
  return /(โอนเงินสำเร็จ|ทำรายการสำเร็จ|จ่ายบิลสำเร็จ|เติมเงินสำเร็จ|สแกนตรวจสอบ|สแกนเพื่อตรวจสอบ|แสกนเพื่อตรวจสอบ|รหัสอ้างอิง|เลขที่รายการ|ไปยัง\s*\n)/i.test(text) || detectBankFromQR(text) !== null;
}

function isCardPromotionText(text) {
  if (!text) return false;
  if (/(?:^\s*PROMOTION\b|\bPROMOTION\s*\[|^\s*CARD\s*BENEFIT\b|\bCARD\s*BENEFIT\s*\[)/i.test(text)) return true;
  return /(?:รับเครดิตเงินคืน|เครดิตเงินคืนสูงสุด|รับเงินคืน|รับคะแนนสะสม|คะแนนสะสม\s*[0-9,]+|คุณได้รับ[^\n]{0,30}(?:พอยต์|คะแนน|points?)|พอยต์พิเศษ|รับ\s*[0-9,]+\s*(?:amaze\s*)?(?:points?|พอยต์|คะแนน)|เพียงเปิดบัญชี|เปิดบัญชี(?:เงินฝาก)?ดิจิทัล|ด้วยโค้ด\s*[A-Z0-9]{4,}|ประกันสะสมทรัพย์|ลุ้นทานฟรี|ร้านติดดาว|เพียงใช้จ่าย[^\n]{0,30}ครบ(?:ทุก)?|กดลงทะเบียน|ascend\s*pay\s*next|pay\s*next|สมัครง่าย|ไม่ใช้เอกสาร|อนุมัติไว|วงเงินสูงสุด|ใช้ก่อนจ่ายทีหลัง|สมัครเลย|เมื่อสมัครบัตร|สมัครบัตรเครดิต|รับ\s*[0-9,]+\s*บาท\s*เมื่อใช้จ่าย|เพิ่มอีก\s*[0-9,.]+\s*บ\.|รับสูงสุด\s*[0-9,]+\s*บาท|ตลอดรายการ|ยกเลิก\s*SMS|ยกเลิก\s*(?:รับ)?ข้อมูลข่าวสาร|ไม่เสียดอกเบี้ย|ใช้เท่าที่จำเป็นและชำระคืน|แบ่งชำระ|ผ่อนชำระ\s*0%|ผ่อน\s*0%|ลดซ้อน|เพียงเป็นสมาชิก|all\s*member|เพียงช้อปครบ|ช้อปครบ|ช้อปให้คุ้ม|ลงทะเบียนบน\s*UCHOOSE|บัตรเครดิตลงท้าย\s*\d{4}\s*รับเครดิต|ใช้จ่ายครบ|ใช้จ่ายสะสม(?:ขั้นต่ำ)?|สะสมยอดใช้จ่าย|เพียงทำรายการภายใน|7app|แจกฟรี|ลุ้นรับ|แลกคะแนน|แลกพอยท์|ใช้เพียง\s*[0-9,]+\s*(?:คะแนน|พอยท์|points?)|สะสม[^\n]{0,30}รีวอร์ด|แลกรับ\s*(?:code|คูปอง|โค้ด|บัตรกำนัล|ของรางวัล)|มูลค่า\s*[0-9,]+\s*บาท\*?|แลกเพียง\s*[0-9,]+\s*(?:คะแนน|พอยท์|points?)|ปกติ\s*[0-9,]+\s*(?:คะแนน|พอยท์|points?)|แลก\s*[0-9,]+\s*(?:คะแนน|พอยท์|points?)|แลกรับคืน|สาขาที่ร่วมรายการ|\bRewards\s*(?:\+|Points)\b|รับประกันโดย|ทำหน้าที่ประชาสัมพันธ์|ผู้ซื้อต้องทำความเข้าใจ|ก่อนตัดสินใจทำประกัน|คูปองส่วนลด|รับส่วนลด|ส่วนลดสูงสุด|ลดสูงสุด|เปลี่ยน(?:ยอด)?(?:รูด)?เป็นผ่อน|แบ่งจ่ายรายเดือน|รับสิทธิ์(?:ซื้อ|ส่วนลด|พิเศษ|ชม|เข้า|ฟรี)?|สิทธิพิเศษ|เอกสิทธิ์|ซื้อบัตรก่อนใคร|จองก่อนใคร|ผู้ถือบัตร[^\n]{0,50}รับสิทธิ์|เฉพาะผู้ถือบัตร|สำหรับผู้ถือบัตร|ดูเงื่อนไข|เงื่อนไขเป็นไปตาม|รายละเอียดเพิ่มเติม\s*คลิก|โอนจ่ายง่าย|ไม่ต้องจ่ายเงินสด|โปรโมชั[น่]|\bpromo(?:tion)?\b|\bpre[\-\s]?sale\b|\bearly\s*bird\b|\bexclusive\s*offer\b|\bprivilege\b|special\s*offer|cash\s*back\s*offer|spend\s+more|installment\s*0%|convert\s*to\s*installment|point\s*redemption|\bcoupon\b|\bvoucher\b|opt\s*out\s*sms)/i.test(text);
}

function isCardBillPaymentText(text) {
  if (!text) return false;
  return /(?:ชำระบัญชี|ดำเนินการชำระบัญชี|ชำระค่าบัตร|จ่ายค่าบัตร|ผลการชำระค่าบัตร|ชำระยอดบัตร|ชำระเงินบัตรเครดิต|ได้รับการชำระ(?:แล้ว)?|ชำระแล้วเมื่อวันที่|ขอบคุณที่ชำระ|ได้รับชำระ(?:เงิน|ยอด)|ยอดชำระเงินจะถูกบันทึก|payment\s*(?:received|posted|credited)|thank\s*you\s*for\s*(?:your\s*)?(?:card\s*)?payment|credit\s*card\s*payment\s*(?:of|received))/i.test(text);
}

function isCardVoidText(text) {
  if (!text) return false;
  return /(?:^\s*VOID\b|\bVOID\s*\[|ยกเลิกรายการสำหรับบัตร|ยกเลิกรายการ(?:ใช้)?บัตร|รายการถูกยกเลิก|\bvoided\b|\breversed\b|\bcancelled\s+(?:card|transaction)\b|\btransaction\s+(?:voided|cancelled|canceled|reversed)\b)/i.test(text);
}

function isCardDeclinedOrStatementText(text) {
  if (!text) return false;
  const isDeclined = /(?:รายการถูกปฏิเสธ|ปฏิเสธรายการ|ไม่อนุมัติ|ทำรายการไม่สำเร็จ|ใช้บัตรไม่สำเร็จ|วงเงินไม่พอ|ยอดเงินไม่พอ|\bdeclined\b|\bunsuccessful\b|\binsufficient\s*(?:funds|credit|balance)\b|\btransaction\s*(?:failed|declined|rejected)\b|\bcard\s*(?:declined|blocked|suspended)\b)/i.test(text);
  if (isDeclined) return true;
  const isLifecycleOrReminder = /(?:บัตร(?:เครดิต)?[^\n]{0,25}อนุมัติแล้ว|อนุมัติบัตร(?:ใหม่|เครดิต)|เพิ่มวงเงิน|ขยายวงเงิน|ขอเพิ่มวงเงิน|วงเงิน(?:อนุมัติ|ถาวร|ชั่วคราว)|แจ้งเตือนล่วงหน้า|จะมีการหักบัญชีอัตโนมัติ|credit\s*limit\s*(?:increase|approved)|card\s*(?:activated|approved)|upcoming\s*auto[\-\s]*debit)/i.test(text);
  if (isLifecycleOrReminder) return true;
  return /(?:สรุปยอดบัตร|ใบแจ้งยอด|ตรวจดูใบแจ้งยอด|ยอดที่ต้องชำระ|ยอดเรียกเก็บ|ยอดเต็ม\s*[0-9,]+|ชำระขั้นต่ำ|ครบกำหนด\s*(?:การ)?ชำระ|วันครบกำหนด\s*(?:การ)?ชำระ|กำหนดชำระ(?:เงิน|บัตร)?|ชำระ(?:เงิน)?ภายในวันที่|ช่องทางการชำระเงิน|ขออภัยหากท่านชำระเงินแล้ว|\bstatement\b|\bminimum\s*payment\b|\bpayment\s*due\b|\bdue\s*date\b|\bbilling\s*cycle\b)/i.test(text);
}

function isWalletTopupText(text) {
  if (!text) return false;
  return /(?:เติมเงินเข้า\s*(?:truemoney|true\s*money|wallet|วอลเล็ท|shopeepay|line\s*pay|rabbit\s*line)|เติมเงิน(?:เข้า)?วอลเล็ท|top[\-\s]*up\s*(?:truemoney|wallet|shopeepay|line\s*pay)|เงินเข้า\s*(?:truemoney|wallet|วอลเล็ท))/i.test(text);
}

function isCardRefundOrCashbackText(text) {
  if (!text) return false;
  return /(?:คืนเงินเข้าบัตร|เงินคืนเข้าบัตร|ได้รับเงินคืน|ได้รับเครดิตเงินคืน|เครดิตเงินคืน|\brefund(?:ed)?\b|\bcash\s*back\b)/i.test(text);
}

function isBankAccountAlertText(text) {
  if (!text) return false;
  // กรองแจ้งเตือน LINE KhunThong (ขุนทอง) ที่มีคนจ่ายเงิน/สรุปบิล ไม่ใช่สลิปจ่ายเงินของเรา
  if (/(?:khunthong|ขุนทอง|บิล\s*["'“”].*["'“”]\s*จ่ายแล้ว)/i.test(text)) {
    return true;
  }
  // แจ้งเตือนเงินเข้า/ได้รับเงินโอน/เงินฝาก ทุกธนาคาร (LINE BK, Kept, KBank, SCB, KTB, BBL, BAY, ttb, MAKE ฯลฯ) ไม่ใช่รายจ่ายแน่นอน แม้จะมีรูปแบบคล้ายสลิป
  if (/(?:^|\s)(?:เงินเข้า|คุณได้รับเงิน|ได้รับเงิน(?:โอน|เข้า|ปันผล)?|ได้รับดอกเบี้ย|รับเงิน(?:จาก|โอน|เข้า|ผ่าน)|รับโอน(?:เงิน|\s+[0-9,])|โอนเงินเข้า|มีเงิน[^\n]{0,30}(?:เข้า|โอนเข้า)|เงินเดือนเข้า|ยอดเงินเข้า|\byou\s+received\b|\bmoney\s+received\b|\bincoming\s+transfer\b|\btransfer\s*in\b|\btransfer\s+deposit\b|account\s*\([^\)]*\)\s*deposit|\bdeposit(?:ed)?\s+to\b|\bcredited\s+to\s+(?:your\s+)?(?:account|acct)\b)/i.test(text)) {
    return true;
  }
  if (hasRealSlipMarkers(text)) return false;
  // แจ้งเตือนเงินเข้า/โอนเข้าบัญชี หรือหักบัญชี (บ/ช) ไม่ใช่การใช้จ่ายบัตรเครดิตแน่นอน แม้จะมีชื่อธนาคาร+เลข 4 หลัก (เช่น "จาก BAY x0558")
  if (/(?:โอนเข้า|เข้า\s*บ\/?ช|เข้าบัญชี|จาก\s*บ\/?ช|หัก\s*บ\/?ช)/i.test(text)) {
    return true;
  }
  const hasCardKeyword = /(บัตรเครดิต|บัตรเดบิต|credit\s*card|debit\s*card|ขอบคุณที่ใช้บัตร|รายการใช้บัตร|ใช้จ่ายผ่านบัตร|ใช้บัตร|รูดบัตร|ตัดบัตร|หักบัตร|\bcard\b|\b(?:ktc|cardx|firstchoice|aeon|uchoose)\b|(?:uob|citi|kcc|bay|scb|kbank|ttb|bbl)[-\s]*(?:[xX\*]{1,4}[-\s]*)?\d{4}\b)/i.test(text);
  if (hasCardKeyword) return false;
  return /(?:เงินออก|เงินเข้า|โอนเข้า|โอนออก|โอนเงินเข้า|ถอนเงินจากบัญชี|จากบัญชี|เข้าบัญชี|ยอดเงินที่ใช้ได้|ยอดคงเหลือ|คงเหลือ\s*[0-9,]+|เหลือ\s*[0-9,]+\.[0-9]{2}|krungthai\s*connext|kbank\s*live|scb\s*connect|ttb\s*touch|\bavailable\s*balance\b)/i.test(text);
}

// QR-Optional Slip Gate: ผ่านได้ทั้งสลิปที่มี QR และไม่มี QR แต่กันรูปทั่วไป แจ้งเตือนบัญชี และ SMS บัตรเครดิตออก
function isPureCardSmsText(text) {
  if (!text) return false;
  if (hasRealSlipMarkers(text)) return false;
  if (isCardPromotionText(text) || isCardBillPaymentText(text) || isCardVoidText(text) || isCardDeclinedOrStatementText(text) || isCardRefundOrCashbackText(text)) return true;
  return /(ใช้จ่ายผ่านบัตร|ใช้จ่ายบัตร|ขอบคุณที่ใช้บัตร|รายการใช้บัตร|ใช้บัตร\s*[A-Za-z0-9\*Xx\-]|รูดบัตร|ตัดบัตร|บัตรเครดิต.*(?:อนุมัติ|ยอด|ชำระ|จำนวน)|(?:บัตร|card|ktc|cardx|firstchoice|aeon|uob|uchoose)[\s\-]*[xX\*]{1,4}[-\s]*\d{4}\b|credit\s*card.*(?:spent|approved|txn|charge|purchase)|(?:spent|charged|approved|purchase)\b.*\b(?:card|x-?\d{4}|\*\d{4})\b)/i.test(text);
}

function isLikelySlip(text) {
  if (!text || text.trim().length < 8) return false;
  if (isBankAccountAlertText(text)) return false;
  if (isPureCardSmsText(text)) return false;
  if (!hasRealSlipMarkers(text) && (isCardPromotionText(text) || isCardBillPaymentText(text) || isCardVoidText(text) || isCardDeclinedOrStatementText(text) || isCardRefundOrCashbackText(text) || isWalletTopupText(text))) {
    return false;
  }

  if (detectBankFromQR(text) !== null) return true;
  if (extractRefId(text) !== null) return true;
  if (detectBank(text) !== "OTHER") return true;

  if (/(โอนเงิน|ทำรายการ|จ่ายบิล|ชำระเงิน|เติมเงิน|ถอนเงิน|รายการสำเร็จ|โอนสำเร็จ|จ่ายสำเร็จ|ชำระสำเร็จ|สแกนตรวจสอบ|สแกนเพื่อตรวจสอบ|สแกน\s*QR|ค่าธรรมเนียม|ฟรีค่าธรรมเนียม|ผู้รับโอน|เข้าบัญชี|ไปยัง|บัญชีต้นทาง|รหัสพร้อมเพย์|พร้อมเพย์|promptpay|จำนวนเงิน|ยอดโอน|ยอดชำระ|บันทึกช่วยจำ|โน้ตช่วยจำ|transfer|payment|transaction|successful|completed|receipt|e-slip)/i.test(text)) {
    return true;
  }

  return false;
}

function extractAmountRobust(text) {
  if (!text) return 0;

  // ตัดบรรทัดค่าธรรมเนียม, ยอดเงินคงเหลือ/ใช้ได้, เวลา (เช่น เวลา 9.00 น.), เลข ID/Running Number ยาว, ดอกเบี้ย (%), เลขท้ายบัตร (X-2066) และเบอร์โทรศัพท์ออกก่อน
  const feeSafeText = text
    .replace(/^.*(?:ค่าธรรมเนียม|ฟรีค่าธรรมเนียม|\bfee\b|จำนวนสลาก).*$/gim, "")
    .replace(/\b\d+\s*ใบ\b/gi, " ")
    .replace(/เวลา\s*\d{1,2}[.:]\d{2}(?:\s*น\.?)?/gi, " ")
    .replace(/\b(?:[01]?\d|2[0-3])\.[0-5]\d\s*น(?:\.|(?![ก-๙A-Za-z]))/gi, " ")
    .replace(/(?:ยอดเงินที่ใช้ได้|ยอดคงเหลือ|วงเงินคงเหลือใช้ได้|วงเงินคงเหลือ|วงเงินใช้ได้|คงเหลือใช้ได้|available\s*(?:balance|credit))[^\d\n\r]{0,20}[0-9,]+(?:\.[0-9]{1,2})?(?:\s*(?:THB|บาท|บ\.|฿))?/gi, " ")
    .replace(/^.*(?:CPN\s*Running\s*Number|Payment\s*Hub\s*ID|รหัสร้านค้า|รหัสธุรกรรม|รหัสอ้างอิง|เลขที่รายการ|เลขที่อ้างอิง|Order\s*ID|Transaction\s*ID|Biller\s*ID).*$/gim, "")
    .replace(/\b\d{10,}\b/g, " ")
    .replace(/\d+(?:,\d{3})*\s*(?:คะแนน|พอยท์|points?|pts?)/gi, " ")
    .replace(/\d+(?:\.\d+)?\s*%/g, " ")
    .replace(/(?:[xX\*]{1,4}[\-\s]*)\d{3,4}\b/g, " ")
    .replace(/\b0[2689][\-\s]?\d{3}[\-\s]?\d{4}\b/g, " ");

  const NUM_PATTERN = "([0-9]{1,3}(?:,[0-9]{3})+(?:\\.[0-9]{1,2})?|[0-9]{1,7}(?:\\.[0-9]{1,2})?)";
  const DEC_OR_CURR_NUM = "([0-9]{1,3}(?:,[0-9]{3})*\\.[0-9]{1,2}|[0-9]{1,7}\\.[0-9]{1,2}|[0-9]{1,3}(?:,[0-9]{3})+)";

  // 0. หากมียอดรวมสุทธิชัดเจน (เช่น "ยอดชำระทั้งหมด ฿ 527.33" ในบิล TrueMoney) ให้ดึงยอดรวมก่อน
  const totalMatch = feeSafeText.match(new RegExp("(?:ยอดชำระทั้งหมด|ยอดรวมทั้งหมด|Total\\s*Payment|Grand\\s*Total)[^\\d\\n\\r]{0,45}[\\r\\n\\s]*" + NUM_PATTERN, "i"));
  if (totalMatch) {
    const val = parseFloat(totalMatch[1].replace(/,/g, ""));
    if (val > 0) return val;
  }

  // 1A. ตรวจจับตาม Keyword นำหน้า โดยบังคับทศนิยม/ลูกน้ำก่อน (กันเลข (2) หลังชื่อคนไปชนกับคำว่า "จำนวน:")
  const kwStrictRe = new RegExp(
    "(?:ยอดชำระทั้งหมด|ยอดชำระ|จำนวนเงิน|จำนวน(?!\\s*สลาก)|ยอดเงิน(?!\\s*ที่ใช้ได้)|ยอดใช้จ่าย|ยอดโอน|ยอดรูด|ยอดหัก|ยอดใช้|ยอด(?!\\s*(?:คงเหลือ|วงเงิน|สะสม|เงินที่ใช้ได้))|Amount|Total|Spent|Approved|Charged)[^\\d\\n\\r]{0,18}[\\r\\n\\s]*" + DEC_OR_CURR_NUM,
    "i"
  );
  const kwStrictMatch = feeSafeText.match(kwStrictRe);
  if (kwStrictMatch) {
    const val = parseFloat(kwStrictMatch[1].replace(/,/g, ""));
    if (val > 0) return val;
  }

  // 2. ตรวจจับคู่สกุลเงิน: THB, ฿, บาท, บ. และคำอ่าน "บาท" เพี้ยนจาก iOS OCR (เช่น "60 Un", "60 unn", "60 uาท")
  const currRe = new RegExp(
    "(?:\\bTHB\\b|฿|(?:^|[^ก-๙A-Za-z])บาท(?![ก-๙A-Za-z]))\\s*:?\\s*" + NUM_PATTERN +
    "|" + NUM_PATTERN + "\\s*(?:\\bTHB\\b|฿|(?:บาท|บ\\.|uาท|บn)(?![ก-๙A-Za-z])|(?:Un|unn)(?=\\s|$))",
    "ig"
  );
  const currMatches = [...feeSafeText.matchAll(currRe)].map(m => parseFloat((m[1] || m[2]).replace(/,/g, ""))).filter(v => v > 0);
  if (currMatches.length > 0) {
    // กรณีบิลรวมหลายรายการ (เช่น TrueMoney ที่มีรายการย่อย + ยอดรวม) ให้เลือกยอดสูงสุด
    if (currMatches.length > 1 && /(?:ยอดชำระทั้งหมด|ยอดรวม|truemoney|ทรูมันนี่|บิลทรู)/i.test(feeSafeText)) {
      return Math.max(...currMatches);
    }
    return currMatches[0];
  }

  // 1B. Fallback Keyword แบบอนุญาตจำนวนเต็ม (กรณีไม่มีทศนิยมและไม่มีหน่วยเงิน)
  const kwRe = new RegExp(
    "(?:ยอดชำระทั้งหมด|ยอดชำระ|จำนวนเงิน|จำนวน(?!\\s*สลาก)|ยอดเงิน(?!\\s*ที่ใช้ได้)|ยอดใช้จ่าย|ยอดโอน|ยอดรูด|ยอดหัก|ยอดใช้|ยอด(?!\\s*(?:คงเหลือ|วงเงิน|สะสม|เงินที่ใช้ได้))|Amount|Total|Spent|Approved|Charged)[^\\d\\n\\r]{0,18}[\\r\\n\\s]*" + NUM_PATTERN,
    "i"
  );
  const kwMatch = feeSafeText.match(kwRe);
  if (kwMatch) {
    const val = parseFloat(kwMatch[1].replace(/,/g, ""));
    if (val > 0) return val;
  }

  // 3. Fallback A: ดึงตัวเลขที่มีทศนิยม 2 ตำแหน่ง (รองรับทั้งมี , และไม่มี ,)
  const allDecimals = feeSafeText.match(/\b[0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2}\b/g);
  if (allDecimals) {
    const valid = allDecimals.map(d => parseFloat(d.replace(/,/g, ""))).filter(v => v > 0);
    if (valid.length > 0) return valid[0];
  }

  // 4. Fallback B: ดึงตัวเลขจำนวนเต็มที่มีลูกน้ำคั่นหลักพัน (เช่น 7,500 หรือ 12,000)
  const commaInts = feeSafeText.match(/\b[0-9]{1,3}(?:,[0-9]{3})+\b/g);
  if (commaInts) {
    const valid = commaInts.map(d => parseFloat(d.replace(/,/g, ""))).filter(v => v > 0);
    if (valid.length > 0) return valid[0];
  }

  return 0;
}

function parseSlip(rawInputText, settings) {
  if (!rawInputText) return null;

  // แยกบรรทัด Mini-QR (เช่น บรรทัดแรกจาก Extract QR or Barcode) ออกจากข้อความ OCR ก่อนเสมอ
  const { qrInfo, ocrText } = splitQrAndOcrText(rawInputText);
  const text = ocrText || "";

  if (isPureCardSmsText(text)) return null;
  if (!qrInfo && (isCardPromotionText(text) || isCardBillPaymentText(text) || isCardVoidText(text) || (detectBank(text, qrInfo) !== "TRUEMONEY" && isCardDeclinedOrStatementText(text)) || isCardRefundOrCashbackText(text))) {
    return null;
  }
  if (!qrInfo && !isLikelySlip(rawInputText)) return null;

  const bank = detectBank(text, qrInfo);
  const amount = extractAmountRobust(text);
  if (!(amount > 0)) return null;

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  let rawReceiver = "ไม่ทราบชื่อผู้รับ";

  if (bank === "KBANK") {
    const isKbankMask = (l) => isMaskedAccountNumber(l);
    const isKbankStop = (l) => /^(?:จำนวน|ค่าธรรมเนียม|เลขที่รายการ|รหัสอ้างอิง|สแกน|ตรวจสอบ|Amount|Fee|Transaction\s*ID|Scan\s*for|Verify\s*Slip)/i.test(l);
    let senderAccIdx = -1;
    let secondAccIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (isKbankStop(lines[i])) break;
      if (isKbankMask(lines[i])) {
        if (senderAccIdx === -1) senderAccIdx = i;
        else { secondAccIdx = i; break; }
      }
    }
    // 1) หากมีเลขบัญชี/บัตรปลายทางชุดที่ 2 (เช่น 4221-82xx-xxxx-7861 หรือ xxxxxxxxx3394) ให้ย้อนขึ้นไปหาชื่อร้าน/ผู้รับเหนือเลขชุดที่ 2
    if (secondAccIdx !== -1 && secondAccIdx > senderAccIdx + 1) {
      for (let back = 1; back <= 3; back++) {
        let candIdx = secondAccIdx - back;
        if (candIdx <= senderAccIdx) break;
        const rawLine = lines[candIdx].trim();
        if (/^\d{4,}$/.test(rawLine) || /^(ธนาคาร|ธ\.|พร้อมเพย์|PromptPay|ไปยัง|KBank|Kasikorn)/i.test(rawLine)) continue;
        if (/^(?:COMPANY\s+LIMITED|LIMITED|CO\.?,?\s*LTD\.?|PUBLIC\s+COMPANY\s+LIMITED|PCL|จำกัด(?:\s*\(มหาชน\))?)$/i.test(rawLine) && candIdx - 1 > senderAccIdx) {
          candIdx -= 1;
        }
        const cl = resolveReceiverCandidate(lines, candIdx);
        if (!isNoiseReceiverCandidate(cl)) {
          rawReceiver = cl;
          break;
        }
      }
    }
    // 2) Fallback: ไล่ลงมาจากเลขบัญชีผู้โอน (หรือบรรทัด KBank/Kasikorn กรณี OCR อ่านเลขบัญชีไม่ติด)
    let kbankScanStart = senderAccIdx;
    if (kbankScanStart === -1) {
      const kbankBankIdx = lines.findIndex(l => /^(?:KBank|Kasikorn|ธ\.?กสิกรไทย|ธนาคารกสิกรไทย|กสิกรไทย)$/i.test(l.trim()));
      if (kbankBankIdx !== -1 && !isKbankStop(lines[kbankBankIdx])) {
        kbankScanStart = kbankBankIdx;
      }
    }
    if (rawReceiver === "ไม่ทราบชื่อผู้รับ" && kbankScanStart !== -1) {
      for (let candIdx = kbankScanStart + 1; candIdx < Math.min(kbankScanStart + 10, lines.length); candIdx++) {
        if (isKbankStop(lines[candIdx])) break;
        if (senderAccIdx !== -1 && isKbankMask(lines[candIdx])) break;
        if (senderAccIdx === -1 && isKbankMask(lines[candIdx])) continue;
        if (/^(ธนาคาร|ธ\.|พร้อมเพย์|PromptPay|ไปยัง|KBank|Kasikorn)/i.test(lines[candIdx]) || /^\d{4,}$/.test(lines[candIdx])) continue;
        if (/^(?:KB|APIB)[A-Z0-9]{6,}$/i.test(lines[candIdx].trim())) continue;
        const cl = resolveReceiverCandidate(lines, candIdx);
        if (!isNoiseReceiverCandidate(cl)) {
          rawReceiver = cl;
          break;
        }
      }
    }
  }

  if (rawReceiver === "ไม่ทราบชื่อผู้รับ") {
    const toIdx = lines.findIndex(l => /^(?:ไปยัง|ไปที่|โอนไปยัง|ผู้รับโอน|เข้าบัญชี|จ่ายให้|ชำระเงินให้|ชำระให้|ถึง|Pay\s*to\b|Paid\s*to\b|To(?:\s*[:\-])?$)/i.test(l) || l.includes("ไปยัง"));
    if (toIdx !== -1) {
      const rawLineAfterLabel = lines[toIdx].includes("ไปยัง")
        ? lines[toIdx].replace(/.*ไปยัง/i, "")
        : lines[toIdx].replace(/^(?:ไปที่|โอนไปยัง|ผู้รับโอน|เข้าบัญชี|จ่ายให้|ชำระเงินให้|ชำระให้|ถึง|Pay\s*to\b|Paid\s*to\b)/i, "");
      let sameLine = cleanReceiverName(rawLineAfterLabel);
      if (!isNoiseReceiverCandidate(sameLine)) {
        rawReceiver = sameLine;
      } else {
        // กรณี Shortcut OCR รวบป้ายคอลัมน์ซ้าย ("จาก" -> "ไปยัง" หรือ "From" -> "To") ติดกันโดยไม่มีชื่อผู้โอนคั่นกลาง (พบบ่อยในสลิป SCB/BBL)
        const fromIdx = lines.findIndex(l => /^(?:จาก|From)(?:\s*[:\-])?$/i.test(l));
        const isStackedFromToLabels =
          fromIdx !== -1 &&
          toIdx > fromIdx &&
          lines.slice(fromIdx + 1, toIdx).every(l => !/[ก-๙a-zA-Z\d]/.test(l));

        const isSectionStopLine = (l) =>
          /^(จำนวนเงิน|จำนวน|ยอดเงิน|ยอดโอน|ยอดชำระ|ค่าธรรมเนียม|ฟรีค่าธรรมเนียม|บันทึกช่วยจำ|โน้ตช่วยจำ|หมายเหตุ|ข้อความถึงผู้รับ|รหัสอ้างอิง|เลขที่รายการ|ผู้รับเงินสามารถ|สแกน|แสกน|ตรวจสอบ|โอนแล้ว|เก็บให้ดีนะ|Amount|Total\s*amount|Transaction\s*(?:date|ID|details)|Order\s*ID|Payment\s*method|Location|Fee|Memo|Note|Biller\s*ID|Merchant\s*ID|Reference\s*No|Refernce\s*no|Bank\s*reference)\b/i.test(l);

        const isMaskedAccLine = (l) => isMaskedAccountNumber(l);

        const isPartySkipLine = (l) =>
          isMaskedAccLine(l) ||
          /^[\(\uff08]?[\d\-\s#]{6,}[\)\uff09]?$/.test(l) ||
          /^(ธนาคาร|ธ\.|พร้อมเพย์|PromptPay|Bangkok\s*Bank|Kasikorn\s*Bank|Krungthai\s*Bank|Siam\s*Commercial\s*Bank|Bank\s*of\s*Ayudhya|by\s+ttb\b|(?:BBL|KBANK|SCB|KTB|TTB|BAY|GSB|UOB|UOBT|KKP|CIMBT|TISCO|LHBANK|CLICX)\s*$|xxx|เลขที่|เลขอ้างอิง|รหัสอ้างอิง|หมายเลขอ้างอิง|เลขที่อ้างอิง|ข้อมูลอ้างอิง|Biller\s*ID|ตรวจสอบสถาน|จำนวน|ยอด|ค่าธรรมเนียม|Amount|Total\s*amount|Pay\s*to|Paid\s*to|Payment\s*method|Credit\/Debit\s*Card|Transaction\s*date|Order\s*ID|Transaction\s*ID|บาท|THB)/i.test(l);

        if (isStackedFromToLabels) {
          const partyWindow = [];
          for (let k = toIdx + 1; k < Math.min(toIdx + 10, lines.length); k++) {
            if (isSectionStopLine(lines[k])) break;
            partyWindow.push(k);
          }

          // 1) ใช้เลขบัญชีผู้โอนที่ถูก mask (เช่น xxx-xxx721-6) เป็นจุดคั่น แล้วหยิบบรรทัดชื่อถัดไปเป็นผู้รับ
          const firstSenderMaskPos = partyWindow.findIndex(idx => isMaskedAccLine(lines[idx]));
          if (firstSenderMaskPos !== -1) {
            for (let p = firstSenderMaskPos + 1; p < partyWindow.length; p++) {
              const rIdx = partyWindow[p];
              if (isPartySkipLine(lines[rIdx])) continue;
              const cl = resolveReceiverCandidate(lines, rIdx);
              if (!isNoiseReceiverCandidate(cl)) {
                rawReceiver = cl;
                if (rIdx + 1 < lines.length && !isSectionStopLine(lines[rIdx + 1]) && !isPartySkipLine(lines[rIdx + 1]) && !/^[\(\uff08]/.test(lines[rIdx + 1])) {
                  const nextLine = lines[rIdx + 1].trim();
                  const isBankOrGatewayLine = /^(?:ธนาคาร|ธ\.|กสิกรไทย|ไทยพาณิชย์|กรุงไทย|กรุงเทพ|คลิกซ์|ทหารไทย|ทีเอ็มบีธนชาต|กรุงศรี|ออมสิน|Bangkok\s*Bank|by\s+|promptpay|พร้อมเพย์|เติมเงินพร้อมเพย์|g-wallet|k\s*plus\s*wallet)/i.test(nextLine);
                  if (!isBankOrGatewayLine && /[ก-๙a-zA-Z]/.test(nextLine)) {
                    const joiner = (/[ก-๙]$/.test(rawReceiver) && /^[ก-๙]/.test(nextLine)) ? "" : " ";
                    const combined = cleanReceiverName(rawReceiver + joiner + nextLine);
                    if (combined && !isNoiseReceiverCandidate(combined)) rawReceiver = combined;
                  }
                }
                break;
              }
            }
          }

          // 2) Fallback กรณี OCR ไม่อ่านเลขบัญชีผู้โอน: ข้ามชื่อแรก (ผู้โอน) แล้วหยิบชื่อที่สอง (ผู้รับ)
          if (rawReceiver === "ไม่ทราบชื่อผู้รับ") {
            const validCandidates = [];
            for (const idx of partyWindow) {
              if (isPartySkipLine(lines[idx])) continue;
              const cl = resolveReceiverCandidate(lines, idx);
              if (!isNoiseReceiverCandidate(cl)) {
                validCandidates.push(cl);
              }
            }
            if (validCandidates.length >= 2) {
              rawReceiver = validCandidates[1];
            } else if (validCandidates.length === 1) {
              rawReceiver = validCandidates[0];
            }
          }
        } else {
          for (let j = toIdx + 1; j < Math.min(toIdx + 5, lines.length); j++) {
            if (isSectionStopLine(lines[j])) break;
            if (isPartySkipLine(lines[j])) continue;
            const cl = resolveReceiverCandidate(lines, j);
            if (!isNoiseReceiverCandidate(cl)) {
              rawReceiver = cl;
              // ต่อบรรทัดถัดไปหากเป็นชื่อผู้รับยาวที่ตัดขึ้นบรรทัดใหม่ (เช่น "สภาผู้ปกครองและครูแห่ง" + "ประเทศไทย")
              if (j + 1 < lines.length && !isSectionStopLine(lines[j + 1]) && !isPartySkipLine(lines[j + 1]) && !/^[\(\uff08]/.test(lines[j + 1])) {
                const nextLine = lines[j + 1].trim();
                const isBankOrGatewayLine = /^(?:ธนาคาร|ธ\.|กสิกรไทย|ไทยพาณิชย์|กรุงไทย|กรุงเทพ|คลิกซ์|ทหารไทย|ทีเอ็มบีธนชาต|กรุงศรี|ออมสิน|by\s+|promptpay|พร้อมเพย์|เติมเงินพร้อมเพย์|g-wallet|k\s*plus\s*wallet)/i.test(nextLine);
                if (!isBankOrGatewayLine && /[ก-๙a-zA-Z]/.test(nextLine)) {
                  const joiner = (/[ก-๙]$/.test(rawReceiver) && /^[ก-๙]/.test(nextLine)) ? "" : " ";
                  const combined = cleanReceiverName(rawReceiver + joiner + nextLine);
                  if (combined && !isNoiseReceiverCandidate(combined)) {
                    rawReceiver = combined;
                  }
                }
              }
              break;
            }
          }
        }
      }
    }
  }

  if (rawReceiver === "ไม่ทราบชื่อผู้รับ" && bank === "TRUEMONEY") {
    const detailIdx = lines.findIndex(l => /^(?:Detail|รายละเอียด)(?:\s*[:\-])?$/i.test(l));
    if (detailIdx !== -1 && detailIdx + 1 < lines.length && !/^(?:Location|No\s*data|สถานที่)/i.test(lines[detailIdx + 1])) {
      const cl = resolveReceiverCandidate(lines, detailIdx + 1);
      if (cl.length >= 2 && /[ก-๙a-zA-Z]/.test(cl)) rawReceiver = cl;
    }
    if (rawReceiver === "ไม่ทราบชื่อผู้รับ") {
      const tmIdx = lines.findIndex(l => /^(?:truemoney|ทรูมันนี่)/i.test(l));
      if (tmIdx !== -1) {
        for (let k = tmIdx + 1; k < Math.min(tmIdx + 4, lines.length); k++) {
          const cand = lines[k];
          if (/^(?:ชำระเงิน|จ่ายเงิน|โอนเงิน|เติมเงิน|ทำรายการ|payment|transfer|฿|\d|ยอด|จำนวน)/i.test(cand)) continue;
          const cl = resolveReceiverCandidate(lines, k);
          if (cl.length >= 2 && /[ก-๙a-zA-Z]/.test(cl)) { rawReceiver = cl; break; }
        }
      }
    }
  }

  const names = text.match(/(?:นาย|นางสาว|นาง|น\.ส\.|บริษัท|บจก\.|หจก\.|ร้าน|MR\.|MRS\.|MS\.)\s*[^\r\n]+/gi);
  if (rawReceiver === "ไม่ทราบชื่อผู้รับ" && names && names.length >= 2) {
    rawReceiver = cleanReceiverName(names[1]);
  }
  if (/^(?:วันที่ทำรายการ|จำนวนเงิน|ค่าธรรมเนียม|บันทึกช่วยจำ)\s*/i.test(rawReceiver)) {
    rawReceiver = cleanReceiverName(rawReceiver.replace(/^(?:วันที่ทำรายการ|จำนวนเงิน|ค่าธรรมเนียม|บันทึกช่วยจำ)\s*/i, ""));
  }

  // กรณีเติมเงินพร้อมเพย์ (เช่น SCB "เติมเงินพร้อมเพย์" แล้วชื่อผู้รับจริงอยู่ใน "ข้อมูลเพิ่มเติมจากผู้ให้บริการ")
  if (rawReceiver === "ไม่ทราบชื่อผู้รับ" || /^(?:เติมเงิน(?:พร้อมเพย์)?|พร้อมเพย์|PromptPay|e-Wallet|G-Wallet|QR(?:\s*Payment)?)$/i.test(rawReceiver)) {
    const extraInfoIdx = lines.findIndex(l => /^ข้อมูลเพิ่มเติมจากผู้ให้บริการ/i.test(l));
    if (extraInfoIdx !== -1) {
      let extraCand = lines[extraInfoIdx].replace(/^ข้อมูลเพิ่มเติมจากผู้ให้บริการ\s*[:\-]?\s*/i, "").trim();
      if (!extraCand && extraInfoIdx + 1 < lines.length) {
        extraCand = lines[extraInfoIdx + 1].trim();
      }
      if (extraCand) {
        extraCand = extraCand.replace(/\s*\(\s*K\s*Plus\s*W(?:allet)?\s*\)\s*$/i, "").trim();
        const cleanedExtra = cleanReceiverName(extraCand);
        if (cleanedExtra && !isNoiseReceiverCandidate(cleanedExtra)) {
          rawReceiver = cleanedExtra;
        }
      }
    }
  }

  if (rawReceiver === "ไม่ทราบชื่อผู้รับ") {
    // กรณีสลิปแบบ Kept / 2 คอลัมน์ (มีเลขบัญชี 2 ชุด และชื่อผู้รับอยู่เหนือชื่อธนาคาร+เลขบัญชีชุดที่ 2)
    const maskedIndices = [];
    for (let i = 0; i < lines.length; i++) {
      if (isMaskedAccountNumber(lines[i])) {
        maskedIndices.push(i);
      }
    }
    if (maskedIndices.length >= 2) {
      const secondAccIdx = maskedIndices[1];
      for (let back = 1; back <= 2; back++) {
        const candIdx = secondAccIdx - back;
        if (candIdx < 0) break;
        const cl = resolveReceiverCandidate(lines, candIdx);
        if (!isNoiseReceiverCandidate(cl)) {
          rawReceiver = cl;
          break;
        }
      }
    }
  }

  if (rawReceiver === "ไม่ทราบชื่อผู้รับ") {
    for (let i = 0; i < lines.length; i++) {
      if (isMaskedAccountNumber(lines[i])) {
        for (let offset = 1; offset <= 3 && (i + offset) < lines.length; offset++) {
          const cand = lines[i + offset];
          if (/^(202\d|\d{1,2}\s+[A-Za-zก-๙]|ทันที|โอนเงิน|จ่ายบิล|จำนวน|ยอด|ค่าธรรมเนียม|เลขอ้างอิง|รหัสอ้างอิง|หมายเลขอ้างอิง|เลขที่อ้างอิง|เลขที่รายการ|รายละเอียด|บันทึกช่วยจำ|โน้ตช่วยจำ|หมายเหตุ|ข้อความถึงผู้รับ|วันที่ทำรายการ|Pay\s*to|Paid\s*to|Transaction|Order\s*ID|Total\s*amount|Payment\s*method|THB|บาท|Fee|Memo|Note)/i.test(cand)) break;
          const cl = resolveReceiverCandidate(lines, i + offset);
          if (!isNoiseReceiverCandidate(cl)) { rawReceiver = cl; break; }
        }
        if (rawReceiver !== "ไม่ทราบชื่อผู้รับ") break;
      }
    }
  }

  if (rawReceiver === "ไม่ทราบชื่อผู้รับ" && names && names.length === 1) {
    if (!/(?:จาก|โอนจาก|บัญชีต้นทาง)/i.test(text.substring(0, text.indexOf(names[0])))) {
      rawReceiver = cleanReceiverName(names[0]);
    }
  }

  const ref = (qrInfo && qrInfo.ref) ? qrInfo.ref : extractRefId(text);
  const realDateISO = parseSlipDateTimeToISO(text, ref);
  const memo = extractSlipMemo(text);
  let fallbackCat = autoCategorize(rawReceiver);
  if (fallbackCat === "📦 ทั่วไป" && isSelfTransferByName(text, rawReceiver)) {
    fallbackCat = SELF_TRANSFER_CATEGORY;
  }
  if (fallbackCat === "📦 ทั่วไป" && memo) {
    fallbackCat = autoCategorize(memo);
  }
  const resolved = MerchantMemory.apply(settings, rawReceiver, fallbackCat);

  return {
    amount,
    receiver: resolved.receiver,
    rawReceiver: resolved.rawReceiver,
    bank,
    ref,
    date: realDateISO,
    category: resolved.category,
    channel: "slip",
    note: memo
  };
}

const FALLBACK_FX_TO_THB = {
  JPY: 0.23,
  CNY: 4.85,
  USD: 34.5,
  EUR: 37.2,
  GBP: 43.8,
  KRW: 0.025,
  SGD: 25.8,
  HKD: 4.45,
  TWD: 1.07,
  AUD: 22.5,
  CHF: 39.2,
  MYR: 7.8,
  VND: 0.00136
};

async function fetchFxRatesWithCache() {
  const CACHE_KEY = "slip_fx_rates_cache_v1";
  const TTL_MS = 24 * 60 * 60 * 1000;
  try {
    if (Keychain.contains(CACHE_KEY)) {
      const cached = JSON.parse(Keychain.get(CACHE_KEY));
      if (cached && cached.ts && (Date.now() - cached.ts) < TTL_MS && cached.rates) {
        return { ...FALLBACK_FX_TO_THB, ...cached.rates };
      }
    }
  } catch (e) {}

  try {
    const req = new Request("https://open.er-api.com/v6/latest/THB");
    req.timeoutInterval = 2;
    const raw = await req.loadString();
    const data = JSON.parse(raw);
    if (data && data.result === "success" && data.rates) {
      const nextRates = {};
      for (const code of Object.keys(FALLBACK_FX_TO_THB)) {
        const perThb = Number(data.rates[code]);
        if (perThb > 0) {
          nextRates[code] = Math.round((1 / perThb) * 100000) / 100000;
        }
      }
      try {
        Keychain.set(CACHE_KEY, JSON.stringify({ ts: Date.now(), rates: nextRates }));
      } catch (e) {}
      return { ...FALLBACK_FX_TO_THB, ...nextRates };
    }
  } catch (e) {}
  return { ...FALLBACK_FX_TO_THB };
}

function getCachedFxRatesSync() {
  try {
    if (typeof Keychain !== "undefined" && Keychain.contains("slip_fx_rates_cache_v1")) {
      const cached = JSON.parse(Keychain.get("slip_fx_rates_cache_v1"));
      if (cached && cached.rates) return { ...FALLBACK_FX_TO_THB, ...cached.rates };
    }
  } catch (e) {}
  return { ...FALLBACK_FX_TO_THB };
}

function convertForeignAmountToThb(amount, currencyTag, fxRates) {
  if (!currencyTag || !(amount > 0)) return { thbAmount: amount, fxNote: "" };
  const code = String(currencyTag).replace(/[\[\]]/g, "").toUpperCase();
  const rate = (fxRates && fxRates[code]) || FALLBACK_FX_TO_THB[code];
  if (!(rate > 0)) return { thbAmount: amount, fxNote: currencyTag };
  const thbAmount = Math.max(0.01, Math.round(amount * rate * 100) / 100);
  const origStr = Number.isInteger(amount) ? amount.toLocaleString() : amount.toLocaleString(undefined, { maximumFractionDigits: 2 });
  const fxNote = `[${code} ${origStr} ≈ ฿${Math.round(thbAmount).toLocaleString()}]`;
  return { thbAmount, fxNote };
}

function extractCardAmountAndCurrency(text) {
  if (!text) return { amount: 0, currencyTag: "" };
  const safeText = text
    .replace(/\u00a0/g, " ")
    .replace(/เวลา\s*\d{1,2}[.:]\d{2}(?:\s*น\.?)?/gi, " ")
    .replace(/\b(?:[01]?\d|2[0-3])\.[0-5]\d\s*น(?:\.|(?![ก-๙A-Za-z]))/gi, " ")
    .replace(/(?:ยอดเงินที่ใช้ได้|ยอดคงเหลือ|วงเงินคงเหลือใช้ได้|วงเงินคงเหลือ|วงเงินใช้ได้|คงเหลือใช้ได้|available\s*(?:balance|credit))[^\d\n\r]{0,20}[0-9,]+(?:\.[0-9]{1,2})?(?:\s*(?:THB|บาท|บ\.|฿))?/gi, " ")
    .replace(/\d+(?:,\d{3})*\s*(?:คะแนน|พอยท์|points?|pts?)/gi, " ")
    .replace(/\d+(?:\.\d+)?\s*%/g, " ")
    .replace(/(?:[xX\*]{1,4}[\-\s]*)\d{3,4}\b/g, " ")
    .replace(/\b0[2689][\-\s]?\d{3}[\-\s]?\d{4}\b/g, " ");

  const NUM = "([0-9]{1,3}(?:,[0-9]{3})+(?:\\.[0-9]{1,2})?|[0-9]{1,7}(?:\\.[0-9]{1,2})?)";

  // 1. ถ้ามีสกุลเงินบาท (THB / ฿ / บาท / บ.) ชัดเจน ให้ดึงยอดบาทก่อนเสมอ
  const thbRe = new RegExp(
    "(?:\\bTHB(?![A-Za-z])|฿|(?:^|[^ก-๙A-Za-z])บาท(?![ก-๙A-Za-z]))\\s*:?\\s*" + NUM +
    "|" + NUM + "\\s*(?:\\bTHB\\b|฿|(?:บาท|บ\\.)(?![ก-๙A-Za-z]))",
    "i"
  );
  const thbMatch = safeText.match(thbRe);
  if (thbMatch) {
    const val = parseFloat((thbMatch[1] || thbMatch[2]).replace(/,/g, ""));
    if (val > 0) return { amount: val, currencyTag: "" };
  }

  // 2. ตรวจจับสกุลเงินต่างประเทศ (JPY, USD, EUR, GBP, KRW, SGD, HKD, TWD, CNY, AUD, CHF, MYR, VND)
  const fxList = [
    ["JPY", "(?:\\bJPY\\b|¥|เยน)"],
    ["USD", "(?:\\bUSD\\b|US\\$|\\$|ดอลลาร์)"],
    ["EUR", "(?:\\bEUR\\b|€|ยูโร)"],
    ["GBP", "(?:\\bGBP\\b|£|ปอนด์)"],
    ["KRW", "(?:\\bKRW\\b|₩|วอน)"],
    ["SGD", "(?:\\bSGD\\b|S\\$)"],
    ["HKD", "(?:\\bHKD\\b|HK\\$)"],
    ["TWD", "(?:\\bTWD\\b|NT\\$)"],
    ["CNY", "(?:\\bCNY\\b|\\bRMB\\b|หยวน)"],
    ["AUD", "(?:\\bAUD\\b|A\\$)"],
    ["CHF", "\\bCHF\\b"],
    ["MYR", "\\bMYR\\b"],
    ["VND", "\\bVND\\b"],
  ];
  for (const [code, sym] of fxList) {
    const fxRe = new RegExp(sym + "\\s*:?\\s*" + NUM + "|" + NUM + "\\s*" + sym, "i");
    const m = safeText.match(fxRe);
    if (m) {
      const val = parseFloat((m[1] || m[2]).replace(/,/g, ""));
      if (val > 0) return { amount: val, currencyTag: `[${code}]` };
    }
  }

  // 3. Fallback เดิมสำหรับข้อความที่ไม่ได้ระบุหน่วยเงิน
  return { amount: extractAmountRobust(text), currencyTag: "" };
}

function isNonMerchantCardLine(line) {
  const s = (line || "").trim();
  if (!s || s.length < 2) return true;
  if (/^(?:SPENDING|NOTICE|PROMOTION|VOID|ALERT|SMS)\b/i.test(s)) return true;
  if (/^\[.*\]$/.test(s)) return true;
  if (/^(?:คุณได้|ขอบคุณที่ใช้บัตร|รายการใช้บัตร|ใช้จ่ายผ่านบัตร|thank\s*you|your\s+(?:credit\s+)?card)/i.test(s)) return true;
  if (/^(?:ยอด|จำนวน|amount|total|spent|approved|charged|on|date|time|วันที่|เวลา)\b/i.test(s)) return true;
  if (/^[0-9,.\s:/\-]+(?:\s*(?:THB|JPY|USD|EUR|GBP|KRW|SGD|HKD|TWD|CNY|บาท|บ\.))?$/i.test(s)) return true;
  if (/^(?:[xX\*]{1,4}[-\s]*\d{4}|บัตร\s*[xX\*]{0,4}[-\s]*\d{4})$/i.test(s)) return true;
  return false;
}

function cleanCardMerchantCandidate(raw) {
  return (raw || "")
    .trim()
    .replace(/^(?:merchant|shop|store|ร้าน)\s*[:\-]\s*/i, "")
    .replace(/[\.\,\-\:\s]+$/, "")
    .trim();
}

function extractCardMetaAndMerchant(text) {
  let rawMerchant = "บัตรเครดิต (ไม่ระบุร้าน)";
  const promoStop = "(?:\\s{2,}|:\\s*Ref\\b|\\s+(?:[0-9,]+(?:\\.[0-9]{1,2})?\\s*(?:THB|JPY|USD|EUR|GBP|KRW|SGD|HKD|TWD|CNY|บาท|บ\\.)|OTP=|ห้ามเปิดเผย|Never\\s+share\\s+OTP|รับสิทธิ์|รับเครดิต|ผ่อน|อัตราดอกเบี้ย|ดอกเบี้ย|นานสูงสุด|สนใจโทร|สอบถาม|โทร\\.?|คลิก|เพิ่มเติม|เวลา|วันที่|คงเหลือ|วงเงิน|ใช้ได้|ยอด|จำนวน|เมื่อ|บัตร|amount|total|on\\s+\\d|at\\s+\\d|for\\s+(?:THB|JPY|USD)|via\\b|with\\s+card)|\\.(?:\\s|$)|\\r?\\n|$)";
  const merchantChars = "[A-Za-z0-9\\s\\.\\-\\*\\_\\&\\'\\/\\(\\)\\+,#ก-๙]+?";
  const mReAt = new RegExp("@\\s*(" + merchantChars + ")" + promoStop, "i");
  const mReLoc = new RegExp("(?:(?:^|\\s)(?:ที่|ณ|ร้าน)\\s+|\\b(?:at|to|paid\\s*to|merchant\\s*:)\\s*)(" + merchantChars + ")" + promoStop, "i");
  const mReAfterCard = new RegExp("(?:[xX\\*]{1,4}[-\\s]*\\d{4})\\s+([A-Za-z0-9\\*\\_\\&\\'\\/\\(\\)\\+,#ก-๙][A-Za-z0-9\\s\\.\\-\\*\\_\\&\\'\\/\\(\\)\\+,#ก-๙]{1,40}?)(?=\\s+(?:ยอด|จำนวน|amount|total|[0-9,]+(?:\\.[0-9]{1,2})?\\s*(?:THB|JPY|USD|บาท|บ\\.))|\\r?\\n|$)", "i");
  const mReAfterAmount = new RegExp("(?:(?:THB|JPY|USD)\\s*[0-9,]+(?:\\.[0-9]{1,2})?|(?:THB|JPY|USD|บาท|บ\\.))\\s+([A-Za-zก-๙][A-Za-z0-9\\s\\.\\-\\*\\_\\&\\'\\/\\(\\)\\+,#ก-๙]{1,40}?)(?=\\s*(?:\\.\\s*OTP=|OTP=|วันที่|เวลา|on\\s+\\d|via\\b|with\\b)|\\r?\\n|$)", "i");

  const mMatch = text.match(mReAt) || text.match(mReLoc) || text.match(mReAfterCard) || text.match(mReAfterAmount);
  if (mMatch) {
    let rawCand = mMatch[1];
    // กรณีชื่อร้านตัดขึ้นบรรทัดใหม่ (เช่น "ที่ CHUBB SAMAGGI\n   INSURANCE")
    const afterMatchIdx = (mMatch.index || 0) + mMatch[0].length;
    const restAfter = text.slice(afterMatchIdx);
    const contLine = restAfter.match(/^(?:\r?\n)?[ \t]*([A-Z][A-Z0-9\s\.\-&]{2,30})(?=\r?\n|$)/);
    if (contLine && !/^(?:OTP|REF|THB|USD|JPY|FEE|AMOUNT|TOTAL|AVAILABLE|BALANCE)/i.test(contLine[1].trim())) {
      rawCand = rawCand.trim() + " " + contLine[1].trim();
    }
    let cleaned = cleanCardMerchantCandidate(rawCand);
    cleaned = cleaned.replace(/^(?:AMP|PAY|OPN|2C2P)\*/i, "").replace(/:\s*Ref[-:\s]*[A-Za-z0-9]+.*$/i, "").trim();
    if (cleaned && !isNonMerchantCardLine(cleaned)) {
      rawMerchant = cleaned;
    }
  }

  // Fallback สำหรับ Notification หลายบรรทัดที่วางชื่อร้านไว้บนบรรทัดเดี่ยว
  if (rawMerchant === "บัตรเครดิต (ไม่ระบุร้าน)") {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (!isNonMerchantCardLine(line)) {
        rawMerchant = cleanCardMerchantCandidate(line) || rawMerchant;
        break;
      }
    }
  }

  let cardBrand = "CARD";
  if (/ktc/i.test(text)) cardBrand = "KTC";
  else if (/kbank|kasikorn/i.test(text)) cardBrand = "KBANK";
  else if (/scb|cardx/i.test(text)) cardBrand = "SCB";
  else if (/ttb|tmb/i.test(text)) cardBrand = "TTB";
  else if (/krungsri|uchoose|uchess|firstchoice|kcc/i.test(text)) cardBrand = "BAY";
  else if (/uob|citi/i.test(text)) cardBrand = "UOB";
  else if (/bbl|bangkok\s*bank/i.test(text)) cardBrand = "BBL";
  else if (/aeon/i.test(text)) cardBrand = "AEON";

  const cardDigits = text.match(/(?:[xX\*]+[\-\s]*|บัตร[\sA-Za-z]*[xX\-]*|no\.?\s*)([\d]{4})\b/i)
                  || text.match(/(?:บัตร|card|x-?)([\dxX]{4})/i);
  const digits = cardDigits ? cardDigits[1] : "";
  const badge = `💳 ${cardBrand}${digits ? " *" + digits : ""}`;
  return { rawMerchant, cardBrand, digits, badge };
}

function parseCreditCardSms(text, settings, fxRates) {
  if (!text) return null;

  // กรองข้อความรหัสยืนยัน OTP ทั่วไป (ยกเว้น OTP ที่มีข้อความใช้จ่ายจริง เช่น For purchase THB... at ... หรือ ชำระ=THB... OTP=...)
  const isPurchaseOtp = /(?:for\s+purchase\s+(?:thb|usd|jpy|eur|gbp|[a-z]{3})\s*[\d,]+.*\(otp=|otp=\d{4,8}\)\s+at\s+|ชำระ\s*=\s*(?:thb|฿|[a-z]{3})\s*[\d,]+.*otp=)/i.test(text);
  if (!isPurchaseOtp && /(?:\botp\b|รหัส\s*otp|รหัสยืนยัน|one[\-\s]*time\s*password|ห้ามบอกรหัส)/i.test(text)) {
    return null;
  }
  if (
    isBankAccountAlertText(text) ||
    isCardPromotionText(text) ||
    isCardBillPaymentText(text) ||
    isCardVoidText(text) ||
    isCardDeclinedOrStatementText(text) ||
    isCardRefundOrCashbackText(text) ||
    isWalletTopupText(text)
  ) {
    return null;
  }

  // บังคับให้ต้องมีตัวบ่งชี้ว่าเป็นบัตร (คำว่า บัตร/card หรือค่ายบัตร+เลขท้าย 4 หลัก เช่น KTC X-2066, UOB-2945 หรือ For purchase ... OTP)
  const hasCardIndicator = isPurchaseOtp || /(หมายเลขบัตร|บัตรเครดิต|บัตรเดบิต|credit\s*card|debit\s*card|ขอบคุณที่ใช้บัตร|รายการใช้บัตร|ใช้จ่ายผ่านบัตร|ใช้บัตร|รูดบัตร|ตัดบัตร|หักบัตร|\bcard\b|\b(?:ktc|cardx|firstchoice|aeon|uchoose|krungsri)\b.*\b[xX\*]{0,4}[-\s]*\d{4}\b|(?:uob|citi|kcc|bay|scb|kbank|ttb|bbl)[-\s]*(?:[xX\*]{1,4}[-\s]*)?\d{4}\b)/i.test(text);
  const hasSpendAction = /(จำนวนเงิน|ชำระ\s*=|ใช้จ่าย|ยอด|อนุมัติ|รูด|ตัด|หัก|ขอบคุณที่ใช้บัตร|รายการใช้บัตร|มีการใช้บัตร|spending|spent|approved|charged|purchase|\b(?:thb|jpy|usd|eur|gbp|krw|sgd|hkd|twd|cny|บาท)\b)/i.test(text);
  if (!hasCardIndicator || !hasSpendAction) return null;

  const { amount: rawAmount, currencyTag } = extractCardAmountAndCurrency(text);
  if (!(rawAmount > 0)) return null;
  const { thbAmount: amount, fxNote } = convertForeignAmountToThb(rawAmount, currencyTag, fxRates);

  const { rawMerchant, badge } = extractCardMetaAndMerchant(text);

  const now = new Date();
  let finalSmsDate = now.toISOString();
  const rawDateISO = parseSlipDateTimeToISO(text);
  if (rawDateISO) {
    const d = new Date(rawDateISO);
    if (!isNaN(d.getTime())) {
      const hasTimeInText = /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(text);
      if (hasTimeInText) {
        finalSmsDate = d.toISOString();
      } else {
        d.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
        finalSmsDate = d.toISOString();
      }
    }
  }

  const fallbackCat = autoCategorize(rawMerchant);
  const resolved = MerchantMemory.apply(settings, rawMerchant, fallbackCat);

  return {
    amount,
    receiver: resolved.receiver,
    rawReceiver: resolved.rawReceiver,
    bank: badge,
    ref: "CC-" + Date.now(),
    date: finalSmsDate,
    category: resolved.category,
    channel: "card",
    note: fxNote || currencyTag
  };
}

function parseCardVoidAction(text, settings) {
  if (!text || hasRealSlipMarkers(text) || !isCardVoidText(text)) return null;
  const { amount } = extractCardAmountAndCurrency(text);
  if (!(amount > 0)) return null;

  const { rawMerchant, digits, badge } = extractCardMetaAndMerchant(text);
  const resolved = MerchantMemory.apply(settings, rawMerchant, "📦 ทั่วไป");
  return {
    amount,
    digits,
    badge,
    rawMerchant,
    receiver: resolved.receiver,
    rawReceiver: resolved.rawReceiver
  };
}

function applyCardVoidCancellation(records, voidInfo, nowMs = Date.now()) {
  if (!Array.isArray(records) || !voidInfo) return { cancelled: false, removedRecord: null, records };
  const maxAgeMs = 24 * 60 * 60 * 1000;
  const wantKey = normalizeMerchantKey(voidInfo.rawReceiver || voidInfo.rawMerchant);
  const wantAliasKey = normalizeMerchantKey(voidInfo.receiver);

  let bestIdx = -1;
  let bestScore = -1;
  let bestTime = -1;

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r) continue;
    const isCard = (r.channel === "card") || (r.bank && r.bank.includes("💳"));
    if (!isCard) continue;
    if (Math.abs(Number(r.amount) - voidInfo.amount) >= 0.01) continue;

    const rTime = safeDate(r.date).getTime();
    if (nowMs - rTime > maxAgeMs || rTime - nowMs > 5 * 60 * 1000) continue;

    if (voidInfo.digits && r.bank && r.bank.includes("*") && !r.bank.includes("*" + voidInfo.digits)) {
      continue;
    }

    let score = 1;
    if (voidInfo.digits && r.bank && r.bank.includes("*" + voidInfo.digits)) score += 2;
    const rKey = normalizeMerchantKey(r.rawReceiver || r.receiver);
    const rAliasKey = normalizeMerchantKey(r.receiver);
    if (wantKey && wantKey !== normalizeMerchantKey("บัตรเครดิต (ไม่ระบุร้าน)")) {
      if (rKey === wantKey || rAliasKey === wantAliasKey || rKey.includes(wantKey) || wantKey.includes(rKey)) {
        score += 4;
      }
    }

    if (score > bestScore || (score === bestScore && rTime > bestTime)) {
      bestScore = score;
      bestTime = rTime;
      bestIdx = i;
    }
  }

  if (bestIdx < 0) return { cancelled: false, removedRecord: null, records };
  const next = records.slice();
  const [removedRecord] = next.splice(bestIdx, 1);
  return { cancelled: true, removedRecord, records: next };
}

function getIncomingText() {
  const parts = [];
  const pushPart = (val) => {
    if (val === undefined || val === null) return;
    const s = String(val).trim();
    if (s && !parts.includes(s)) parts.push(s);
  };

  if (args.shortcutParameter !== undefined && args.shortcutParameter !== null) {
    if (Array.isArray(args.shortcutParameter)) {
      const joinedArr = args.shortcutParameter
        .map(x => (typeof x === "string" ? x : (x && typeof x === "object" ? (x.content || x.body || x.text || "") : String(x || ""))))
        .filter(Boolean)
        .join("\n");
      pushPart(joinedArr);
    } else if (typeof args.shortcutParameter === "string") {
      pushPart(args.shortcutParameter);
    } else if (typeof args.shortcutParameter === "object") {
      // ข้ามกรณีผู้ใช้เผลอส่งออบเจกต์รูปภาพ (Image) เข้าช่อง with โดยตรง เพื่อไม่ให้แปลงเป็นข้อความขยะ
      if (!(args.shortcutParameter.size && typeof args.shortcutParameter.size.width === "number")) {
        pushPart(args.shortcutParameter.content || args.shortcutParameter.body || args.shortcutParameter.text || "");
      }
    } else {
      pushPart(String(args.shortcutParameter));
    }
  }

  // รวมค่าใน args.plainTexts (ช่อง Texts ของ Run Script) เข้ามาต่อท้ายเสมอ ไม่ทิ้งเมื่อ shortcutParameter มีค่า
  if (args.plainTexts && Array.isArray(args.plainTexts) && args.plainTexts.length > 0) {
    args.plainTexts.forEach(t => pushPart(t));
  }

  if (parts.length === 0 && args.queryParameters && args.queryParameters.text) {
    pushPart(args.queryParameters.text);
  }

  return parts.length > 0 ? parts.join("\n") : null;
}

function getIncomingImage() {
  try {
    if (typeof args !== "undefined" && args) {
      if (Array.isArray(args.images) && args.images.length > 0 && args.images[0]) {
        return args.images[0];
      }
      if (
        args.shortcutParameter &&
        typeof args.shortcutParameter === "object" &&
        args.shortcutParameter.size &&
        typeof args.shortcutParameter.size.width === "number"
      ) {
        return args.shortcutParameter;
      }
    }
  } catch (e) {}
  return null;
}

function parseInputData(rawText, settings, fxRates) {
  if (!rawText) return null;
  const looksLikeBankSlip = /(?:โอนเงินสำเร็จ|ทำรายการสำเร็จ|จ่ายบิลสำเร็จ|เติมเงินสำเร็จ|สแกน(?:เพื่อ)?ตรวจสอบ|รหัสอ้างอิง|เลขที่รายการ|Biller\s*ID|Transaction\s*(?:successful|reference))/i.test(rawText) || detectBankFromQR(rawText) !== null;
  if (!looksLikeBankSlip && /(?:หมายเลขบัตร|บัตรเครดิต|บัตรเดบิต|credit\s*card|debit\s*card|OTP=)/i.test(rawText)) {
    const smsFirst = parseCreditCardSms(rawText, settings, fxRates);
    if (smsFirst) return smsFirst;
  }
  const slip = parseSlip(rawText, settings);
  if (slip) return slip;
  return parseCreditCardSms(rawText, settings, fxRates);
}

function isRealTransactionRef(ref) {
  return Boolean(ref && typeof ref === "string" && !ref.startsWith("CC-") && !ref.startsWith("MANUAL-"));
}

function extractCardDigitsFromBank(bank) {
  const m = (bank || "").match(/\*(\d{4})\b/);
  return m ? m[1] : "";
}

function isDuplicateTransaction(existingList, parsed) {
  const parsedTime = safeDate(parsed.date).getTime();
  const hasRealRef = isRealTransactionRef(parsed.ref);
  const parsedDigits = extractCardDigitsFromBank(parsed.bank);

  return existingList.some(item => {
    const itemHasRealRef = isRealTransactionRef(item.ref);
    if (hasRealRef && itemHasRealRef) {
      return item.ref === parsed.ref;
    }
    const diffHours = Math.abs(parsedTime - safeDate(item.date).getTime()) / (1000 * 60 * 60);
    const sameAmount = Math.abs((item.amount || 0) - parsed.amount) < 0.01;
    if (!sameAmount) return false;

    // กรณีบัตรเครดิต (เช่น SMS + App Notification เด้งซ้ำใน 3 นาที): บัตรใบเดียวกัน + ยอดเท่ากันถือว่าซ้ำทันที
    const itemIsCard = (item.channel === "card") || (item.bank && item.bank.includes("💳"));
    if (parsed.channel === "card" && itemIsCard && diffHours < (3 / 60)) {
      const itemDigits = extractCardDigitsFromBank(item.bank);
      if (!parsedDigits || !itemDigits || parsedDigits === itemDigits) {
        return true;
      }
    }

    const windowHours = parsed.channel === "card" ? (5 / 60) : 2;
    const sameParty = (item.receiver === parsed.receiver) ||
                      (parsed.rawReceiver && item.rawReceiver && item.rawReceiver === parsed.rawReceiver) ||
                      (parsed.rawReceiver && item.receiver === parsed.rawReceiver);
    return diffHours < windowHours && sameParty;
  });
}

function findSuspectedDuplicate(existingList, parsed) {
  if (!parsed || !parsed.amount) return null;
  const parsedTime = safeDate(parsed.date).getTime();
  const tenMinMs = 10 * 60 * 1000;
  return existingList.find(item => {
    const diffMs = Math.abs(parsedTime - safeDate(item.date).getTime());
    const sameAmount = Math.abs((item.amount || 0) - parsed.amount) < 0.01;
    return diffMs <= tenMinMs && sameAmount;
  }) || null;
}

// --------------------------------------------------------
// 4. Multi-Size & Lock Screen Luxury Widget Layer
// --------------------------------------------------------

function matchesQuickFilter(r, qFilter) {
  if (!qFilter) return true;
  if (qFilter === "BIG") return Number(r.amount || 0) >= 1000;
  if (qFilter === "INSTALLMENT") return /ผ่อน\s*\d+\/\d+/i.test(String(r.note || ""));
  if (qFilter === "DUP") return String(r.note || "").includes("อาจซ้ำ");
  if (qFilter === "LATENIGHT") {
    const h = safeDate(r.date).getHours();
    return (h >= 21 || h < 5);
  }
  if (qFilter.startsWith("DAY:")) {
    return toLocalYMD(r.date) === qFilter.slice(4);
  }
  return true;
}

function computeInsightsMetrics(records, selectedYM, settings) {
  const cycle = getBillingCycleForKey(selectedYM, settings);
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayMap = {};
  let weekdaySum = 0;
  let weekendSum = 0;

  const invCatName = (typeof INVEST_CATEGORY !== "undefined") ? INVEST_CATEGORY : "📈 ลงทุน";
  const selfCatName = (typeof SELF_TRANSFER_CATEGORY !== "undefined") ? SELF_TRANSFER_CATEGORY : "🔄 โอนตัวเอง";
  (records || []).forEach(r => {
    if (r.category === invCatName || r.category === selfCatName) return;
    if (getBillingCycleKeyForDate(r.date, settings) !== selectedYM) return;
    const ymd = toLocalYMD(r.date);
    const amt = Number(r.amount || 0);
    dayMap[ymd] = (dayMap[ymd] || 0) + amt;

    const dt = safeDate(r.date);
    const dow = dt.getDay();
    if (dow === 0 || dow === 6) {
      weekendSum += amt;
    } else {
      weekdaySum += amt;
    }
  });

  const days = [];
  let maxDayTotal = 0;
  let noSpendDays = 0;
  let totalWeekdaysElapsed = 0;
  let totalWeekendsElapsed = 0;

  for (let i = 0; i < cycle.days; i++) {
    const d = new Date(cycle.start.getFullYear(), cycle.start.getMonth(), cycle.start.getDate() + i);
    const ymd = toLocalYMD(d);
    const total = dayMap[ymd] || 0;
    if (total > maxDayTotal) maxDayTotal = total;
    const isFuture = d.getTime() > todayMidnight.getTime();
    if (!isFuture) {
      if (total === 0) noSpendDays += 1;
      const dow = d.getDay();
      if (dow === 0 || dow === 6) totalWeekendsElapsed += 1;
      else totalWeekdaysElapsed += 1;
    }
    days.push({ ymd, day: d.getDate(), dow: d.getDay(), total, isFuture });
  }

  days.forEach(d => {
    if (d.isFuture) d.level = -1;
    else if (d.total === 0) d.level = 0;
    else if (maxDayTotal <= 0) d.level = 1;
    else {
      const ratio = d.total / maxDayTotal;
      d.level = ratio >= 0.75 ? 4 : (ratio >= 0.45 ? 3 : (ratio >= 0.2 ? 2 : 1));
    }
  });

  const weekdayAvg = totalWeekdaysElapsed > 0 ? Math.round(weekdaySum / totalWeekdaysElapsed) : 0;
  const weekendAvg = totalWeekendsElapsed > 0 ? Math.round(weekendSum / totalWeekendsElapsed) : 0;

  return { cycle, days, noSpendDays, weekdayAvg, weekendAvg };
}

function buildSmartPaydayQuote(ctx, seedVal) {
  const budget = Number(ctx.budget || 0);
  const total = Number(ctx.total || 0);
  const remDays = Math.max(1, Number(ctx.remDays || 1));
  const cycleDays = Math.max(1, Number(ctx.cycleDays || 30));
  const daysPassed = Math.max(1, cycleDays - remDays + 1);
  const todayTotal = Number(ctx.todayTotal || 0);
  const hourNow = Number(ctx.hourNow !== undefined ? ctx.hourNow : new Date().getHours());
  const topCat = ctx.topCat || "รายการทั่วไป";
  const noSpendDays = Number(ctx.noSpendDays || 0);

  if (!(budget > 0)) {
    const avg = Math.round(total / daysPassed);
    const head = `⏳ อีก ${remDays} วันครบรอบเดือน • เฉลี่ยวันละ ฿${avg.toLocaleString()}`;
    const sub = `💡 หมวดหลักรอบนี้: ${topCat}`;
    return { state: "NO_BUDGET", head, sub, text: `${head} — ${sub}` };
  }

  const pct = Math.round((total / budget) * 100);
  const timePct = Math.max(1, Math.round((daysPassed / cycleDays) * 100));
  const paceRatio = (pct / timePct);
  const dailySafe = Math.max(0, Math.floor((budget - total) / remDays));
  const leftAmt = Math.max(0, Math.round(budget - total));
  const overAmt = Math.max(0, Math.round(total - budget));

  let state = "ON_TRACK";
  if (total > budget) state = "OVER_BUDGET";
  else if (daysPassed === 1) state = "PAYDAY_TODAY";
  else if (daysPassed <= 5 && pct > 25) state = "EARLY_HEAVY";
  else if (remDays <= 5 && pct <= 85) state = "FINAL_SAFE";
  else if (remDays <= 5) state = "FINAL_TIGHT";
  else if (todayTotal === 0 && hourNow >= 12) state = "NO_SPEND";
  else if (paceRatio > 1.2) state = "FAST_PACE";

  const BANK = {
    OVER_BUDGET: {
      a: ["🛑 เกินงบแล้ว!", "🚨 สัญญาณเตือนงบบาน!", "⚠️ ทะลุเพดานงบ!", "💸 งบหมดหน้าตักแล้ว!"],
      b: [
        `เกินมา ฿${overAmt.toLocaleString()} (อีก ${remDays} วันครบรอบ)`,
        `ใช้ไป ${pct}% แล้ว เหลืออีก ${remDays} วัน`,
        `ล้ำเส้นงบมา ฿${overAmt.toLocaleString()} หนักสุดที่ ${topCat}`
      ],
      c: ["หยุดเติมตะกร้าช้อปปิ้งก่อน!", "เปิดโหมดประหยัดฉุกเฉินด่วน", "งดเดลิเวอรีสัก 2-3 วันนะ", "รีเซ็ตวินัยใหม่รอบหน้าเอาคืน!"]
    },
    PAYDAY_TODAY: {
      a: ["🎉 วันแรกของรอบ!", "✨ Happy Payday!", "🚀 เริ่มรอบใหม่แล้ว!", "💰 เงินพร้อมลุย!"],
      b: [
        `เหลือเวลาอีก ${remDays} วัน • ใช้วันละ ฿${dailySafe.toLocaleString()}`,
        `งบรอบนี้ ฿${Math.round(budget).toLocaleString()} (วันละ ฿${dailySafe.toLocaleString()})`,
        `เป้าหมายวันละไม่เกิน ฿${dailySafe.toLocaleString()} ตลอด ${cycleDays} วัน`
      ],
      c: ["แบ่งออมก่อนใช้ รอดชัวร์!", "ตั้งสติ 3 วันแรกให้อยู่หมัด", "อย่าเพิ่งซัดหนักตั้งแต่วันแรกนะ", "คุมจังหวะดีๆ มีเหลือเก็บแน่นอน"]
    },
    EARLY_HEAVY: {
      a: ["⚡ ต้นเดือนมือหนัก!", "🔥 สปีดแรงเกินต้าน!", "👑 ต้นเดือนอย่างราชา!", "🏎️ ออกตัวแรงมาก!"],
      b: [
        `ผ่านมา ${daysPassed} วัน ซัดไปแล้ว ${pct}%`,
        `งบปลิวไป ${pct}% ทั้งที่เพิ่งวันที่ ${daysPassed}`,
        `ใช้ไป ฿${Math.round(total).toLocaleString()} เหลือวันละ ฿${dailySafe.toLocaleString()}`
      ],
      c: ["เบาได้เบา เดี๋ยวปลายเดือนกินมาม่า 🍜", "ระวังปลายเดือนเป็นผู้ประสบภัย!", "พักกดช้อปสัก 2 วันดึงกราฟกลับ", "ชะลอมือหน่อย ยังทันนะ!"]
    },
    FINAL_SAFE: {
      a: ["🏁 โค้งสุดท้ายสบายๆ!", "☕ อีกนิดเดียวถึงเส้นชัย!", "🌟 วินัยดีมาก!", "🎊 ใกล้ครบรอบแล้ว!"],
      b: [
        `อีก ${remDays} วันครบรอบ เหลืองบตั้ง ฿${leftAmt.toLocaleString()}`,
        `ใช้ไปแค่ ${pct}% เหลือใช้วันละ ฿${dailySafe.toLocaleString()}`,
        `เหลืออีก ${remDays} วัน (รอด ฿0 มาแล้ว ${noSpendDays} วัน)`
      ],
      c: ["ให้รางวัลตัวเองกาแฟดีๆ สักแก้วได้", "เตรียมโอนส่วนที่เหลือไปลงทุนต่อเลย!", "จบสวยแน่นอนรอบนี้", "ยอดเยี่ยม รักษามาตรฐานนี้ไว้!"]
    },
    FINAL_TIGHT: {
      a: ["💪 อึดอีกนิดเดียว!", "🛡️ โค้งสุดท้ายห้ามหลุด!", "⏳ นับถอยหลังวันเงินออก!", "🔥 อีกอึดใจเดียว!"],
      b: [
        `อีก ${remDays} วัน เหลือโควตาวันละ ฿${dailySafe.toLocaleString()}`,
        `ใช้ไป ${pct}% เหลืออีก ฿${leftAmt.toLocaleString()} สำหรับ ${remDays} วัน`,
        `ประคองอีก ${remDays} วัน (วันละ ฿${dailySafe.toLocaleString()})`
      ],
      c: ["เปิดตู้เย็นดูก่อน เผื่อมีของกินเหลือ", "รอดถึงวันเงินเดือนออกแน่นอน!", "งดของหวาน-ชานมสัก 2-3 วัน", "สู้ๆ อีกไม่กี่วันก็รีเซ็ตแล้ว"]
    },
    NO_SPEND: {
      a: ["🛡️ วันนี้ยัง ฿0!", "🎯 ไข่ยังไม่แตก!", "✨ สายแข็งตัวจริง!", "🧘 นิ่งสงบสยบรายจ่าย!"],
      b: [
        `รอดมาแล้ว ${noSpendDays} วันในรอบนี้ • วันละ ฿${dailySafe.toLocaleString()}`,
        `งบใช้ไป ${pct}% (เหลือใช้อีกวันละ ฿${dailySafe.toLocaleString()})`,
        `อีก ${remDays} วันครบรอบ • ยอดวันนี้ยังนิ่งที่ ฿0`
      ],
      c: ["รักษาสถิติไว้ให้จบคืนนี้นะ!", "ปิดแอปช้อปปิ้งแล้วไปนอนได้เลย 😴", "บวก Streak ประหยัดอีก 1 วัน!", "เงินเหลือเก็บเพิ่มขึ้นอีกนิดแล้ว"]
    },
    FAST_PACE: {
      a: ["🏃 ใช้ไวกว่าปฏิทิน!", "🚦 ดึงเบรกมือหน่อย!", "📉 ระวังโค้งท้าย!", "⚡ จังหวะแอบเร็วไปนิด!"],
      b: [
        `เวลาเดิน ${timePct}% แต่งบไป ${pct}% แล้ว`,
        `หนักสุดที่ ${topCat} • เหลือวันละ ฿${dailySafe.toLocaleString()}`,
        `เหลือ ${remDays} วัน โควตาเหลือวันละ ฿${dailySafe.toLocaleString()}`
      ],
      c: ["ลองทำ No-Spend Day พรุ่งนี้ดู 1 วัน", "ชะลอหมวดที่ไม่จำเป็นลงนิดนึง", "ดึงกราฟกลับมาทันแน่นอน", "เช็กดูว่าหมดกับอะไรบ่อยสุด"]
    },
    ON_TRACK: {
      a: ["✨ คุมเกมอยู่หมัด!", "💎 จังหวะกำลังสวย!", "🌿 ใช้จ่ายสมดุลมาก!", "📊 กราฟนิ่งสวยสุดๆ!"],
      b: [
        `เวลาเดิน ${timePct}% เพิ่งใช้ไป ${pct}% (วันละ ฿${dailySafe.toLocaleString()})`,
        `เหลืออีก ${remDays} วัน • ใช้วันละ ฿${dailySafe.toLocaleString()} ได้สบาย`,
        `งบยังเหลือ ฿${leftAmt.toLocaleString()} (No-Spend ${noSpendDays} วัน)`
      ],
      c: ["เตรียมตัวมีเงินเหลือเก็บได้เลย!", "รักษาวินัยนี้ต่อไปเรื่อยๆ นะ", "สมดุลระหว่างใช้ชีวิตกับเก็บเงินดีมาก", "ไม่มีอะไรน่าห่วง ลุยต่อ!"]
    }
  };

  const pool = BANK[state];
  const s = Math.abs(Number(seedVal) || 0);
  const aTxt = pool.a[s % pool.a.length];
  const bTxt = pool.b[Math.floor(s / 3) % pool.b.length];
  const cTxt = pool.c[Math.floor(s / 7) % pool.c.length];
  const head = `${aTxt} ${bTxt}`;
  const sub = `💡 ${cTxt}`;
  return { state, head, sub, text: `${head} — ${cTxt}` };
}

function normalizeCycleConfig(settings) {
  const mode = (settings && settings.cycleMode === "payday") ? "payday" : "calendar";
  const rawDay = settings ? parseInt(settings.paydayDate, 10) : 1;
  const paydayDate = (!isNaN(rawDay) && rawDay >= 1 && rawDay <= 31) ? rawDay : 1;
  return {
    cycleMode: (mode === "payday" && paydayDate > 1) ? "payday" : "calendar",
    paydayDate: (mode === "payday" && paydayDate > 1) ? paydayDate : 1
  };
}

function getBillingCycleForKey(ym, settings) {
  const parts = String(ym).split("-").map(Number);
  const yr = parts[0], mo = parts[1];
  const cfg = normalizeCycleConfig(settings);
  if (cfg.cycleMode !== "payday") {
    const start = new Date(yr, mo - 1, 1);
    const end = new Date(yr, mo, 0);
    return { start, end, startYmd: toLocalYMD(start), endYmd: toLocalYMD(end), days: end.getDate() };
  }
  const daysInStart = new Date(yr, mo, 0).getDate();
  const startDay = Math.min(cfg.paydayDate, daysInStart);
  const start = new Date(yr, mo - 1, startDay);
  const nextBase = new Date(yr, mo, 1);
  const daysInNext = new Date(nextBase.getFullYear(), nextBase.getMonth() + 1, 0).getDate();
  const nextStartDay = Math.min(cfg.paydayDate, daysInNext);
  const end = new Date(nextBase.getFullYear(), nextBase.getMonth(), nextStartDay - 1);
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000) + 1);
  return { start, end, startYmd: toLocalYMD(start), endYmd: toLocalYMD(end), days };
}

function getBillingCycleKeyForDate(dateVal, settings) {
  const d = safeDate(dateVal);
  const cfg = normalizeCycleConfig(settings);
  const yr = d.getFullYear();
  const mo = d.getMonth() + 1;
  const ym = yr + "-" + String(mo).padStart(2, "0");
  if (cfg.cycleMode !== "payday") return ym;
  const daysInThisMonth = new Date(yr, mo, 0).getDate();
  const startDayThisMonth = Math.min(cfg.paydayDate, daysInThisMonth);
  if (d.getDate() >= startDayThisMonth) return ym;
  const prev = new Date(yr, mo - 2, 1);
  return prev.getFullYear() + "-" + String(prev.getMonth() + 1).padStart(2, "0");
}

function computeWidgetMetrics(records, settings) {
  const now = new Date();
  const todayStr = toLocalYMD(now);
  const currentCycleKey = getBillingCycleKeyForDate(now, settings);

  let todayTotal = 0;
  let todayCount = 0;
  let monthTotal = 0;
  let monthCount = 0;

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    days.push({
      ymd: toLocalYMD(d),
      label: (i === 0) ? "Today" : `${d.getDate()}`,
      isToday: (i === 0),
      total: 0
    });
  }

  const catTotals = {};
  const sorted = [...records].sort((a, b) => safeDate(b.date).getTime() - safeDate(a.date).getTime());
  sorted.forEach(r => {
    if (r.category === INVEST_CATEGORY || r.category === SELF_TRANSFER_CATEGORY) return; // แยกยอดลงทุนและโอนตัวเองออกจากยอดรายจ่ายและงบบน Widget
    const dStr = toLocalYMD(r.date);
    if (dStr === todayStr) {
      todayTotal += r.amount;
      todayCount += 1;
    }
    if (getBillingCycleKeyForDate(r.date, settings) === currentCycleKey) {
      monthTotal += r.amount;
      monthCount += 1;
      const catKey = r.category || "📦 ทั่วไป";
      catTotals[catKey] = (catTotals[catKey] || 0) + r.amount;
    }
    const matchDay = days.find(x => x.ymd === dStr);
    if (matchDay) matchDay.total += r.amount;
  });

  const topCategories = Object.entries(catTotals)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, total]) => ({
      name,
      total,
      pct: monthTotal > 0 ? Math.round((total / monthTotal) * 100) : 0
    }));

  const budget = (settings && Number(settings.monthlyBudget) > 0) ? Number(settings.monthlyBudget) : 0;
  let budgetPct = 0;
  let dailySafe = 0;
  let isOverBudget = false;
  let budgetColorHex = "#10B981";

  if (budget > 0) {
    isOverBudget = monthTotal > budget;
    const rawPct = (monthTotal / budget) * 100;
    budgetPct = isOverBudget ? Math.round(rawPct) : (monthTotal === budget ? 100 : Math.min(99, Math.round(rawPct)));
    const cycleInfo = getBillingCycleForKey(currentCycleKey, settings);
    const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const remainingDays = Math.max(1, Math.round((cycleInfo.end.getTime() - todayMidnight.getTime()) / 86400000) + 1);
    dailySafe = Math.max(0, Math.floor((budget - monthTotal) / remainingDays));
    if (isOverBudget) budgetColorHex = "#EF4444";
    else if (budgetPct >= 75) budgetColorHex = "#F59E0B";
  }

  return { now, todayTotal, todayCount, monthTotal, monthCount, days, sorted, topCategories, budget, budgetPct, dailySafe, isOverBudget, budgetColorHex };
}

function formatCompactBaht(val) {
  if (val >= 100000) return "฿" + (val / 1000).toFixed(0) + "k";
  if (val >= 10000) return "฿" + (val / 1000).toFixed(1) + "k";
  return "฿" + Math.round(val).toLocaleString("en-US");
}

function renderPromptPayQrImage(promptPayId) {
  try {
    if (typeof DrawContext === "undefined" || typeof Rect === "undefined") return null;
    const payload = buildPromptPayPayload(promptPayId, 0);
    if (!payload) return null;
    const grid = encodeQrMatrix(payload);
    if (!grid || !grid.length) return null;

    const n = grid.length;
    const quiet = 3;
    const scale = 6;
    const canvasPx = (n + quiet * 2) * scale;

    const dc = new DrawContext();
    dc.size = new Size(canvasPx, canvasPx);
    dc.opaque = true;
    dc.respectScreenScale = false;

    dc.setFillColor(new Color("#FFFFFF"));
    dc.fillRect(new Rect(0, 0, canvasPx, canvasPx));

    dc.setFillColor(new Color("#0F172A"));
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (grid[r][c]) {
          dc.fillRect(new Rect((c + quiet) * scale, (r + quiet) * scale, scale, scale));
        }
      }
    }
    return dc.getImage();
  } catch (e) {
    return null;
  }
}

function formatThaiWidgetDate(d, shortDay) {
  const dt = safeDate(d);
  const daysFull = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสฯ", "ศุกร์", "เสาร์"];
  const daysShort = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];
  const monthsShort = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  const dayLabel = shortDay ? daysShort[dt.getDay()] : daysFull[dt.getDay()];
  return `${dayLabel} ${dt.getDate()} ${monthsShort[dt.getMonth()]}`;
}

function createWidget(records, settings) {
  const family = (typeof config !== "undefined" && config.widgetFamily) ? config.widgetFamily : "medium";
  const m = computeWidgetMetrics(records, settings);
  const isPrivacy = Boolean(settings && settings.privacyMode);
  const widget = new ListWidget();
  const baseAppUrl = URLScheme.forRunningScript();
  const openQrUrl = baseAppUrl + (baseAppUrl.includes("?") ? "&" : "?") + "openQr=1";
  widget.url = baseAppUrl;
  // ตั้งเวลาอนุญาตรีเฟรชรอบถัดไปเป็น 1 นาที (แทน 30 นาทีเดิม) เพื่อไม่ให้ iOS ล็อกแคชค้างนานหลังเปลี่ยนการตั้งค่า
  widget.refreshAfterDate = new Date(Date.now() + 60 * 1000);

  // Lock Screen: Inline above clock
  if (family === "accessoryInline") {
    widget.addText(isPrivacy ? "🙈 ซ่อนยอดใช้จ่าย" : `💸 วันนี้ ฿${Math.round(m.todayTotal).toLocaleString()} • เดือนนี้ ${formatCompactBaht(m.monthTotal)}`);
    return widget;
  }

  // Lock Screen: Rectangular widget
  if (family === "accessoryRectangular") {
    const h = widget.addText(`💸 SLIP OS • ${formatThaiWidgetDate(m.now, true)}`);
    h.font = Font.boldSystemFont(10);
    widget.addSpacer(2);
    const t1 = widget.addText(isPrivacy ? "วันนี้: ฿••••" : `วันนี้: ฿${Math.round(m.todayTotal).toLocaleString("en-US")}`);
    t1.font = Font.boldSystemFont(12);
    const t2 = widget.addText(isPrivacy ? "เดือนนี้: ฿••••" : `เดือนนี้: ฿${Math.round(m.monthTotal).toLocaleString("en-US")}`);
    t2.font = Font.systemFont(11);
    if (m.budget > 0) {
      const bTxt = isPrivacy
        ? "🙈 โหมดซ่อนตัวเลข"
        : (m.isOverBudget ? `⚠️ เกินงบ (${m.budgetPct}%)` : `งบ ${m.budgetPct}% • เหลือ ฿${m.dailySafe.toLocaleString()}/วัน`);
      const t3 = widget.addText(bTxt);
      t3.font = Font.systemFont(9.5);
    }
    return widget;
  }

  const isLight = Boolean(settings && settings.theme === "light");
  const wt = isLight ? {
    grad: ["#F8FAFC", "#E2E8F0"],
    title: "#1E293B",
    datePillBg: "#E2E8F0",
    datePillTxt: "#475569",
    muted: "#64748B",
    today: "#DC2626",
    month: "#0284C7",
    invest: "#059669",
    chartBg: "#FFFFFF",
    chartAlpha: 0.9,
    emptyBar: "#CBD5E1",
    qrCap: "#0284C7",
    rowBg: "#FFFFFF",
    rowAlpha: 0.9,
    rowText: "#0F172A"
  } : {
    grad: ["#252830", "#13151A"],
    title: "#CBD5E1",
    datePillBg: "#1E2430",
    datePillTxt: "#94A3B8",
    muted: "#8E95A5",
    today: "#F87171",
    month: "#38BDF8",
    invest: "#34D399",
    chartBg: "#1A1D24",
    chartAlpha: 0.7,
    emptyBar: "#2B303E",
    qrCap: "#38BDF8",
    rowBg: "#1A1D24",
    rowAlpha: 0.65,
    rowText: "#E2E8F0"
  };

  // Gradient for Home Screen Widgets (Dark Titanium / Clean Light)
  const gradient = new LinearGradient();
  gradient.locations = [0.0, 1.0];
  gradient.colors = [new Color(wt.grad[0]), new Color(wt.grad[1])];
  widget.backgroundGradient = gradient;

  // Small Home Screen Widget (จัดวางแบบการ์ดเต็มพื้นที่ ไม่มีช่องว่างเสียเปล่า)
  if (family === "small") {
    widget.setPadding(9, 10, 9, 10);
    const hdrRow = widget.addStack();
    hdrRow.centerAlignContent();
    const hdr = hdrRow.addText("💳 SLIP OS");
    hdr.font = Font.boldSystemFont(9);
    hdr.textColor = new Color(wt.title);
    hdrRow.addSpacer();
    const dSmall = hdrRow.addText(formatThaiWidgetDate(m.now, true));
    dSmall.font = Font.boldSystemFont(8);
    dSmall.textColor = new Color(wt.muted);
    dSmall.lineLimit = 1;
    widget.addSpacer(5);

    const addSmallCard = (label, countText, valText, valColor) => {
      const card = widget.addStack();
      card.layoutVertically();
      card.backgroundColor = new Color(wt.rowBg, wt.rowAlpha);
      card.cornerRadius = 8;
      card.setPadding(4, 7, 4, 7);

      const topR = card.addStack();
      topR.centerAlignContent();
      const lTxt = topR.addText(label);
      lTxt.font = Font.systemFont(8);
      lTxt.textColor = new Color(wt.muted);
      topR.addSpacer();
      const cTxt = topR.addText(countText);
      cTxt.font = Font.systemFont(7.5);
      cTxt.textColor = new Color(wt.muted);

      const vTxt = card.addText(valText);
      vTxt.font = Font.boldSystemFont(15);
      vTxt.textColor = new Color(valColor);
      vTxt.minimumScaleFactor = 0.7;
      vTxt.lineLimit = 1;
    };

    addSmallCard(
      "ใช้วันนี้",
      m.todayCount > 0 ? `${m.todayCount} รายการ` : "วันนี้ว่าง",
      isPrivacy ? "฿••••" : ("฿" + m.todayTotal.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })),
      wt.today
    );
    widget.addSpacer(4);

    addSmallCard(
      "ใช้เดือนนี้",
      `${m.monthCount} รายการ`,
      isPrivacy ? "฿••••" : ("฿" + m.monthTotal.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })),
      wt.month
    );

    if (m.budget > 0) {
      widget.addSpacer(5);
      if (typeof DrawContext !== "undefined" && typeof Rect !== "undefined") {
        try {
          const bw = 260, bh = 10;
          const dc = new DrawContext();
          dc.size = new Size(bw, bh);
          dc.opaque = false;
          dc.respectScreenScale = false;
          const track = new Path();
          track.addRoundedRect(new Rect(0, 0, bw, bh), 5, 5);
          dc.addPath(track);
          dc.setFillColor(new Color(wt.emptyBar));
          dc.fillPath();
          if (!isPrivacy) {
            const fillW = Math.max(10, Math.min(bw, Math.round((Math.min(100, m.budgetPct) / 100) * bw)));
            const fill = new Path();
            fill.addRoundedRect(new Rect(0, 0, fillW, bh), 5, 5);
            dc.addPath(fill);
            dc.setFillColor(new Color(m.budgetColorHex));
            dc.fillPath();
          }
          const barImg = widget.addImage(dc.getImage());
          barImg.imageSize = new Size(134, 5);
          widget.addSpacer(3);
        } catch (e) {}
      }
      const bInfo = widget.addText(isPrivacy ? "🙈 ซ่อนตัวเลข" : (m.isOverBudget ? `⚠️ เกินงบ ${m.budgetPct}%` : `🎯 งบ ${m.budgetPct}% • ฿${m.dailySafe}/วัน`));
      bInfo.font = Font.boldSystemFont(8.5);
      bInfo.textColor = new Color(m.budgetColorHex);
      bInfo.lineLimit = 1;
    }

    if (!isPrivacy && m.topCategories && m.topCategories.length > 0) {
      widget.addSpacer(2);
      const topC = m.topCategories[0];
      const topTxt = widget.addText(`🏆 ${topC.name} ${formatCompactBaht(topC.total)}`);
      topTxt.font = Font.systemFont(8);
      topTxt.textColor = new Color(wt.title);
      topTxt.lineLimit = 1;
    }
    widget.addSpacer();
    return widget;
  }

  // Medium & Large Home Screen Widgets
  widget.setPadding(family === "large" ? 8 : 10, 12, family === "large" ? 8 : 10, 12);

  const showQrEnabled = Boolean(
    settings &&
    !(settings.showWidgetQr === false || settings.showWidgetQr === "false" || settings.showWidgetQr === "0" || settings.showWidgetQr === 0) &&
    settings.promptPayId
  );
  const ppCheck = showQrEnabled ? validatePromptPayId(settings.promptPayId) : null;
  const qrImg = (ppCheck && ppCheck.valid && !ppCheck.empty)
    ? renderPromptPayQrImage(ppCheck.digits)
    : null;

  const todaySub = m.todayCount > 0 ? `${m.todayCount} รายการวันนี้` : "ยังไม่มีรายการ";
  const monthSub = isPrivacy
    ? "🙈 โหมดซ่อนตัวเลข"
    : (m.budget > 0
      ? (m.isOverBudget
          ? `⚠️ เกินงบ (${m.budgetPct}%)`
          : `🎯 ${m.budgetPct}% • เหลือ ฿${m.dailySafe.toLocaleString()}/วัน`)
      : `${m.monthCount} รายการเดือนนี้`);

  function renderMainSummaryAndChart(container, isCompactWithQr) {
    const header = container.addStack();
    header.centerAlignContent();
    const title = header.addText(isCompactWithQr ? "💳 SLIP OS" : "💳 SLIP DASHBOARD");
    title.font = Font.boldSystemFont(9.5);
    title.textColor = new Color(wt.title);

    header.addSpacer(6);

    const datePill = header.addStack();
    datePill.centerAlignContent();
    datePill.backgroundColor = new Color(wt.datePillBg, 0.95);
    datePill.cornerRadius = 5;
    datePill.setPadding(1.5, 5.5, 1.5, 5.5);
    const dateTxt = datePill.addText(formatThaiWidgetDate(m.now, false));
    dateTxt.font = Font.boldSystemFont(8);
    dateTxt.textColor = new Color(wt.datePillTxt);
    dateTxt.lineLimit = 1;

    header.addSpacer();

    container.addSpacer(isCompactWithQr ? 5 : 6);

    const cardsRow = container.addStack();
    cardsRow.layoutHorizontally();

    addLuxuryMetricCard(
      cardsRow,
      "ใช้วันนี้",
      isPrivacy ? "฿••••" : ("฿" + (m.todayTotal || 0).toLocaleString("en-US", { minimumFractionDigits: isCompactWithQr ? 0 : 2, maximumFractionDigits: isCompactWithQr ? 0 : 2 })),
      wt.today,
      todaySub,
      wt.muted,
      isLight
    );
    cardsRow.addSpacer(6);

    addLuxuryMetricCard(
      cardsRow,
      "ใช้เดือนนี้",
      isPrivacy ? "฿••••" : ("฿" + (m.monthTotal || 0).toLocaleString("en-US", { minimumFractionDigits: isCompactWithQr ? 0 : 2, maximumFractionDigits: isCompactWithQr ? 0 : 2 })),
      wt.month,
      monthSub,
      m.budget > 0 ? m.budgetColorHex : wt.muted,
      isLight
    );

    container.addSpacer(isCompactWithQr ? 5 : 6);

    const chartBox = container.addStack();
    chartBox.backgroundColor = new Color(wt.chartBg, wt.chartAlpha);
    chartBox.cornerRadius = 10;
    chartBox.setPadding(isCompactWithQr ? 6 : 7, isCompactWithQr ? 7 : 9, 5, isCompactWithQr ? 7 : 9);
    chartBox.layoutHorizontally();

    const maxVal = Math.max(...m.days.map(d => d.total), 100);
    const sqrtMax = Math.sqrt(maxVal);
    const barMaxH = isCompactWithQr ? 22 : 26;

    m.days.forEach((d, idx) => {
      const col = chartBox.addStack();
      col.layoutVertically();
      col.centerAlignContent();

      const barWrap = col.addStack();
      barWrap.size = new Size(isCompactWithQr ? 10 : 12, barMaxH);
      barWrap.bottomAlignContent();

      const ratio = d.total > 0 ? (Math.sqrt(d.total) / sqrtMax) : 0;
      const barHeight = d.total > 0 ? Math.max(5, Math.round(barMaxH * ratio)) : 3;

      const stick = barWrap.addStack();
      stick.size = new Size(isCompactWithQr ? 8 : 10, barHeight);
      stick.cornerRadius = 3.5;
      stick.backgroundColor = d.total <= 0
        ? new Color(wt.emptyBar, isLight ? 0.65 : 0.75)
        : (d.isToday ? new Color(wt.today) : new Color(wt.month));

      col.addSpacer(3);

      const lbl = col.addText(d.label);
      lbl.font = Font.systemFont(isCompactWithQr ? 7 : 7.5);
      lbl.textColor = d.isToday ? new Color(wt.today) : new Color("#64748B");

      if (idx < m.days.length - 1) chartBox.addSpacer();
    });
  }

  if (qrImg) {
    const topSplit = widget.addStack();
    topSplit.layoutHorizontally();
    topSplit.centerAlignContent();

    const leftCol = topSplit.addStack();
    leftCol.layoutVertically();
    leftCol.url = baseAppUrl;
    renderMainSummaryAndChart(leftCol, true);

    topSplit.addSpacer(8);

    const qrPt = family === "large" ? 80 : 76;
    const rightCol = topSplit.addStack();
    rightCol.layoutVertically();
    rightCol.centerAlignContent();
    rightCol.backgroundColor = new Color(wt.chartBg, wt.chartAlpha);
    rightCol.cornerRadius = 10;
    rightCol.setPadding(6, 8, 6, 8);
    rightCol.url = openQrUrl;

    const qrHdr = rightCol.addStack();
    qrHdr.centerAlignContent();
    const qrCap = qrHdr.addText("📲 PromptPay");
    qrCap.font = Font.boldSystemFont(8.5);
    qrCap.textColor = new Color(wt.qrCap);
    qrCap.lineLimit = 1;

    rightCol.addSpacer(4);

    const qrFrame = rightCol.addStack();
    qrFrame.backgroundColor = new Color("#FFFFFF");
    qrFrame.cornerRadius = 8;
    qrFrame.setPadding(3, 3, 3, 3);
    const wImg = qrFrame.addImage(qrImg);
    wImg.imageSize = new Size(qrPt, qrPt);

    rightCol.addSpacer(3);

    const qrFoot = rightCol.addText("แตะเพื่อรับเงิน");
    qrFoot.font = Font.systemFont(7.5);
    qrFoot.textColor = new Color(wt.muted);
    qrFoot.lineLimit = 1;
  } else {
    renderMainSummaryAndChart(widget, false);
  }

  // Large Widget: Append Top 3 Categories + 6 Recent Transactions
  if (family === "large") {
    if (m.topCategories && m.topCategories.length > 0) {
      widget.addSpacer(6);
      const topBar = widget.addStack();
      topBar.layoutHorizontally();
      m.topCategories.forEach((tc, ti) => {
        const pill = topBar.addStack();
        pill.centerAlignContent();
        pill.backgroundColor = new Color(wt.rowBg, wt.rowAlpha);
        pill.cornerRadius = 6;
        pill.setPadding(3, 6, 3, 6);
        const icon = (tc.name || "📦").split(" ")[0];
        const shortName = (tc.name || "").replace(icon, "").trim();
        const label = isPrivacy ? `${icon} ${shortName}` : `${icon} ${formatCompactBaht(tc.total)} (${tc.pct}%)`;
        const pTxt = pill.addText(label);
        pTxt.font = Font.boldSystemFont(8.5);
        pTxt.textColor = new Color(wt.rowText);
        pTxt.lineLimit = 1;
        if (ti < m.topCategories.length - 1) topBar.addSpacer(4);
      });
    }

    widget.addSpacer(6);
    const recHdr = widget.addText("รายการล่าสุด");
    recHdr.font = Font.boldSystemFont(9.5);
    recHdr.textColor = new Color(wt.datePillTxt);
    widget.addSpacer(4);

    const topItems = m.sorted.slice(0, 6);
    if (topItems.length === 0) {
      const emp = widget.addText("ยังไม่มีรายการบันทึก");
      emp.font = Font.systemFont(10);
      emp.textColor = new Color("#64748B");
    } else {
      topItems.forEach((item, idx) => {
        const row = widget.addStack();
        row.centerAlignContent();
        row.backgroundColor = new Color(wt.rowBg, wt.rowAlpha);
        row.cornerRadius = 7;
        row.setPadding(4, 8, 4, 8);

        const left = row.addText(`${(item.category || "📦").split(" ")[0]} ${item.receiver || "รายการ"}`);
        left.font = Font.systemFont(10);
        left.textColor = new Color(wt.rowText);
        left.lineLimit = 1;

        row.addSpacer();

        const isInvest = item.category === INVEST_CATEGORY;
        const isSelfTx = item.category === SELF_TRANSFER_CATEGORY;
        const amtPrefix = (isInvest || isSelfTx) ? "฿" : "-฿";
        const right = row.addText(isPrivacy ? "฿•••" : `${amtPrefix}${item.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
        right.font = Font.boldSystemFont(10);
        right.textColor = new Color(isInvest ? wt.invest : (isSelfTx ? wt.month : wt.today));

        if (idx < topItems.length - 1) widget.addSpacer(3);
      });
    }
    widget.addSpacer();
  }

  return widget;
}

function addLuxuryMetricCard(parent, label, value, textColorHex, subText, subColorHex, isLight = false) {
  const card = parent.addStack();
  card.layoutVertically();
  card.backgroundColor = new Color(isLight ? "#FFFFFF" : "#1E222A", isLight ? 0.92 : 0.85);
  card.cornerRadius = 10;
  card.setPadding(6, 8, 6, 8);

  const topRow = card.addStack();
  topRow.layoutHorizontally();
  const lbl = topRow.addText(label);
  lbl.font = Font.systemFont(8.5);
  lbl.textColor = new Color(isLight ? "#64748B" : "#8E95A5");
  lbl.lineLimit = 1;
  topRow.addSpacer();

  card.addSpacer(1.5);

  const val = card.addText(value);
  val.font = Font.boldSystemFont(13);
  val.textColor = new Color(textColorHex);
  val.minimumScaleFactor = 0.72;
  val.lineLimit = 1;

  if (subText) {
    card.addSpacer(1.5);
    const sub = card.addText(subText);
    sub.font = Font.boldSystemFont(7.5);
    sub.textColor = new Color(subColorHex || "#94A3B8");
    sub.lineLimit = 1;
    sub.minimumScaleFactor = 0.8;
  }
}

// --------------------------------------------------------
// 5. Execution Controller & Native Backup/Restore Actions
// --------------------------------------------------------

async function handleExportJson(list, settings) {
  try {
    const fmLocal = FileManager.local();
    const fileName = "SlipDashboard_Backup_" + toLocalYMD(new Date()) + ".json";
    const tmpPath = fmLocal.joinPath(fmLocal.temporaryDirectory(), fileName);
    const payload = {
      version: APP_VERSION,
      exportedAt: new Date().toISOString(),
      settings: settings,
      records: list
    };
    fmLocal.writeString(tmpPath, JSON.stringify(payload, null, 2));
    await ShareSheet.present([tmpPath]);
  } catch (e) {}
}

async function handleBackupOldRecords18Months(list, settings) {
  try {
    const now = new Date();
    const ym = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
    const fileName = "backup_before_" + ym + ".json";
    const cutoffMs = Storage.getExact18MonthCutoff(now).getTime();
    const oldRecords = (Array.isArray(list) ? list : []).filter(r => safeDate(r.date).getTime() < cutoffMs);
    const payload = {
      version: APP_VERSION,
      exportedAt: now.toISOString(),
      retentionCutoff: new Date(cutoffMs).toISOString(),
      oldRecordCount: oldRecords.length,
      totalRecordCount: Array.isArray(list) ? list.length : 0,
      settings: settings,
      records: list
    };
    const jsonStr = JSON.stringify(payload, null, 2);

    const { fm } = Storage.getFM();
    const backupDir = fm.joinPath(fm.documentsDirectory(), "Backups");
    if (!fm.fileExists(backupDir)) {
      try { fm.createDirectory(backupDir, true); } catch (e) {}
    }
    const backupPath = fm.joinPath(backupDir, fileName);
    fm.writeString(backupPath, jsonStr);
    await ShareSheet.present([backupPath]);
    return true;
  } catch (e) {
    return false;
  }
}

function getOrCreateClientToken() {
  const key = "slip_client_token";
  try {
    if (Keychain.contains(key)) {
      const existing = Keychain.get(key);
      if (existing && existing.length >= 8) return existing;
    }
    const uuid = (typeof UUID !== "undefined" && UUID.string)
      ? UUID.string()
      : ("cli-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10));
    Keychain.set(key, uuid);
    return uuid;
  } catch (e) {
    return "";
  }
}

async function fetchDeveloperAnnouncement(wv, settings, recordCount) {
  try {
    if (!ANNOUNCEMENT_FEED_URL || typeof config !== "undefined" && config.runsInWidget) return;
    const LAST_CHECK_KEY = "slip_last_ann_check_ts";
    const SEEN_DATE_KEY = "slip_seen_announcement_date";
    const nowTs = Date.now();
    const COOLDOWN_MS = 60 * 60 * 1000; // 1 ชั่วโมง

    let lastCheckTs = 0;
    try {
      if (Keychain.contains(LAST_CHECK_KEY)) {
        lastCheckTs = Number(Keychain.get(LAST_CHECK_KEY)) || 0;
      }
    } catch (e) {}
    if ((nowTs - lastCheckTs) < COOLDOWN_MS) return;

    try { Keychain.set(LAST_CHECK_KEY, String(nowTs)); } catch (e) {}

    let seenDate = "";
    try {
      if (Keychain.contains(SEEN_DATE_KEY)) {
        seenDate = String(Keychain.get(SEEN_DATE_KEY) || "").trim();
      }
    } catch (e) {}

    const req = new Request(ANNOUNCEMENT_FEED_URL);
    req.method = "POST";
    req.timeoutInterval = 3;
    req.headers = { "Content-Type": "application/json" };
    req.body = JSON.stringify({
      install_id: getOrCreateClientToken(),
      app_version: APP_VERSION,
      run_mode: "app",
      record_count: Number(recordCount) || 0,
      seen_announcement_date: seenDate,
      os: (typeof Device !== "undefined" && Device.systemName)
        ? (Device.systemName() + " " + (Device.systemVersion ? Device.systemVersion() : "")).trim()
        : "iOS"
    });

    const raw = await req.loadString();
    const payload = JSON.parse(raw);
    if (!payload || !payload.active) return;

    const annDate = String(payload.date || "").trim();
    if (!annDate || annDate === seenDate) return;

    const js = `window.__showAnnouncementModal && window.__showAnnouncementModal(${JSON.stringify(payload)});`;
    try { wv.evaluateJavaScript(js, false); } catch (e) {}
  } catch (e) {}
}

async function handleImportJson(currentList, currentSettings) {
  try {
    const paths = await DocumentPicker.open(["public.json", "public.plain-text", "public.data"]);
    if (!paths || paths.length === 0) return { list: currentList, settings: currentSettings };

    const fmLocal = FileManager.local();
    const rawStr = fmLocal.readString(paths[0]);
    if (!rawStr) return { list: currentList, settings: currentSettings };

    const parsedJson = JSON.parse(rawStr);
    let incomingRecords = [];
    let incomingSettings = null;

    if (Array.isArray(parsedJson)) {
      incomingRecords = parsedJson;
    } else if (parsedJson && Array.isArray(parsedJson.records)) {
      incomingRecords = parsedJson.records;
      incomingSettings = parsedJson.settings || null;
    } else {
      const errAlert = new Alert();
      errAlert.title = "รูปแบบไฟล์ไม่ถูกต้อง";
      errAlert.message = "ไม่พบข้อมูลรายการรายจ่ายในไฟล์ JSON ที่เลือก";
      errAlert.addAction("ตกลง");
      await errAlert.present();
      return { list: currentList, settings: currentSettings };
    }

    const modeAlert = new Alert();
    modeAlert.title = "📥 นำเข้าข้อมูล (" + incomingRecords.length + " รายการ)";
    modeAlert.message = "ต้องการรวมเข้ากับข้อมูลเดิม (ข้ามรายการซ้ำ) หรือแทนที่ข้อมูลทั้งหมด?";
    modeAlert.addAction("รวมกับข้อมูลเดิม (แนะนำ)");
    modeAlert.addDestructiveAction("แทนที่ข้อมูลทั้งหมด");
    modeAlert.addCancelAction("ยกเลิก");
    const choice = await modeAlert.present();

    if (choice === -1) return { list: currentList, settings: currentSettings };

    const sanitizedIncoming = incomingRecords
      .filter(r => r && Number(r.amount) > 0)
      .map(r => ({
        id: String(r.id || (Date.now() + Math.random())),
        date: safeDate(r.date).toISOString(),
        amount: Number(r.amount),
        receiver: r.receiver || "ค่าใช้จ่ายทั่วไป",
        rawReceiver: r.rawReceiver || r.receiver || "",
        category: (r.category === "💡 บิล/ค่าใช้จ่าย" ? "💡 บิล" : (r.category || "📦 ทั่วไป")),
        bank: r.bank || "OTHER",
        ref: r.ref || null,
        channel: r.channel || "slip",
        note: r.note || ""
      }));

    let nextList = [];
    if (choice === 1) {
      nextList = sanitizedIncoming;
    } else {
      nextList = [...currentList];
      const existingIds = new Set(nextList.map(x => x.id));
      const existingRefs = new Set(nextList.map(x => x.ref).filter(r => r && !r.startsWith("CC-") && !r.startsWith("MANUAL-")));
      sanitizedIncoming.forEach(item => {
        if (existingIds.has(item.id)) return;
        if (item.ref && existingRefs.has(item.ref)) return;
        nextList.push(item);
        existingIds.add(item.id);
        if (item.ref) existingRefs.add(item.ref);
      });
    }

    let nextSettings = { ...currentSettings };
    if (incomingSettings && typeof incomingSettings === "object") {
      const incPp = typeof incomingSettings.promptPayId === "string" ? incomingSettings.promptPayId.replace(/\D/g, "") : "";
      const incName = typeof incomingSettings.promptPayName === "string" ? incomingSettings.promptPayName.trim() : "";
      if (choice === 1) {
        nextSettings = {
          monthlyBudget: Number(incomingSettings.monthlyBudget) || 0,
          merchantMemory: incomingSettings.merchantMemory || {},
          promptPayId: incPp || nextSettings.promptPayId || "",
          promptPayName: incName || nextSettings.promptPayName || "",
          showWidgetQr: incomingSettings.showWidgetQr !== undefined ? incomingSettings.showWidgetQr !== false : (nextSettings.showWidgetQr !== false)
        };
      } else {
        nextSettings = {
          monthlyBudget: nextSettings.monthlyBudget || Number(incomingSettings.monthlyBudget) || 0,
          merchantMemory: { ...(incomingSettings.merchantMemory || {}), ...(nextSettings.merchantMemory || {}) },
          promptPayId: nextSettings.promptPayId || incPp || "",
          promptPayName: nextSettings.promptPayName || incName || "",
          showWidgetQr: nextSettings.showWidgetQr !== undefined ? nextSettings.showWidgetQr !== false : (incomingSettings.showWidgetQr !== false),
          autoArchive18m: nextSettings.autoArchive18m !== undefined ? Boolean(nextSettings.autoArchive18m) : Boolean(incomingSettings.autoArchive18m)
        };
      }
    }

    let archRes = { activeRecords: nextList, archivedCount: 0 };
    if (nextSettings && nextSettings.autoArchive18m) {
      archRes = await Storage.archiveOldRecordsIfNeeded(nextList, { persistActive: false });
      nextList = archRes.activeRecords;
    }
    Storage.saveData(nextList);
    Storage.saveSettings(nextSettings);

    const okAlert = new Alert();
    okAlert.title = "✅ นำเข้าข้อมูลสำเร็จ";
    okAlert.message = archRes.archivedCount > 0
      ? ("ฐานข้อมูลหลักมี " + nextList.length + " รายการ (แยกเก็บรายการเก่าเข้าไฟล์ Archive รายปีอัตโนมัติ " + archRes.archivedCount + " รายการ)")
      : ("ปัจจุบันมีข้อมูลทั้งหมด " + nextList.length + " รายการ");
    okAlert.addAction("ตกลง");
    await okAlert.present();

    return { list: nextList, settings: nextSettings };
  } catch (e) {
    return { list: currentList, settings: currentSettings };
  }
}

function parseQueryString(url) {
  const out = {};
  if (!url) return out;
  const qIdx = String(url).indexOf("?");
  if (qIdx === -1) return out;
  const raw = String(url).slice(qIdx + 1).split("#")[0];
  if (!raw) return out;
  const parts = raw.split("&");
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const eq = parts[i].indexOf("=");
    const k = eq === -1 ? parts[i] : parts[i].slice(0, eq);
    const v = eq === -1 ? "" : parts[i].slice(eq + 1);
    try {
      out[decodeURIComponent(k.replace(/\+/g, " "))] = decodeURIComponent(v.replace(/\+/g, " "));
    } catch (e) {
      out[k] = v;
    }
  }
  return out;
}

function applySyncAction(q, list, settings) {
  if (!q || !q.action) return { handled: false, list, settings, toast: "" };

  if (q.action === "delete") {
    list = list.filter(item => item.id !== q.id);
    Storage.saveData(list);
    return { handled: true, list, settings, toast: "🗑️ ลบรายการแล้ว" };
  }

  if (q.action === "update_category") {
    const target = list.find(x => x.id === q.id);
    if (target && q.category) {
      const oldRaw = target.rawReceiver || target.receiver;
      target.category = q.category;
      if (MerchantMemory.learn(settings, oldRaw, target.receiver, q.category, null)) {
        Storage.saveSettings(settings);
        const matchKey = normalizeMerchantKey(oldRaw);
        list.forEach(item => {
          if (item.id !== target.id && item.category === "📦 ทั่วไป") {
            if (normalizeMerchantKey(item.rawReceiver || item.receiver) === matchKey) {
              item.category = q.category;
            }
          }
        });
      }
      Storage.saveData(list);
    }
    return { handled: true, list, settings, toast: "✅ อัปเดตหมวดหมู่แล้ว" };
  }

  if (q.action === "edit_item") {
    const target = list.find(x => x.id === q.id);
    if (target) {
      const prevReceiver = target.receiver;
      const baseRaw = target.rawReceiver || prevReceiver;
      if (!target.rawReceiver) target.rawReceiver = baseRaw;

      if (q.date || q.time) {
        if (typeof evaluateRetentionBanner === 'function') evaluateRetentionBanner();
      const now = new Date();
        const prevDate = target.date ? safeDate(target.date) : now;
        let yr = prevDate.getFullYear(), mo = prevDate.getMonth() + 1, da = prevDate.getDate();
        if (q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date)) {
          [yr, mo, da] = q.date.split("-").map(Number);
        }
        let h = prevDate.getHours(), m = prevDate.getMinutes(), s = prevDate.getSeconds();
        if (q.time && /^\d{2}:\d{2}$/.test(q.time)) {
          [h, m] = q.time.split(":").map(Number);
          s = 0;
        }
        target.date = new Date(yr, mo - 1, da, h, m, s).toISOString();
      }
      if (q.amount) target.amount = parseFloat(q.amount);
      if (q.receiver !== undefined) target.receiver = q.receiver;
      if (q.category) target.category = q.category;
      if (q.note !== undefined) target.note = q.note;

      if (MerchantMemory.learn(settings, baseRaw, prevReceiver, target.category, target.receiver)) {
        Storage.saveSettings(settings);
        const matchKey = normalizeMerchantKey(baseRaw);
        list.forEach(item => {
          if (item.id !== target.id && normalizeMerchantKey(item.rawReceiver || item.receiver) === matchKey) {
            if (item.category === "📦 ทั่วไป" && target.category) item.category = target.category;
          }
        });
      }
      Storage.saveData(list);
    }
    return { handled: true, list, settings, toast: "✅ บันทึกการแก้ไขแล้ว" };
  }

  if (q.action === "quick_add") {
    const now = new Date();
    let selectedDate = now;
    if (q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date)) {
      const [yr, mo, da] = q.date.split("-").map(Number);
      selectedDate = new Date(yr, mo - 1, da, now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
    }
    const chLabel = q.channel || "💵 เงินสด";
    const chType = chLabel.includes("💳") ? "card" : (chLabel.includes("📱") ? "slip" : "manual");
    const recName = q.receiver || "ค่าใช้จ่ายทั่วไป";
    const rawAmt = parseFloat(q.amount);
    const curCode = String(q.currency || "THB").trim().toUpperCase();
    let finalAmt = rawAmt;
    let finalNote = (q.note || "").trim();
    if (curCode && curCode !== "THB" && rawAmt > 0) {
      const { thbAmount, fxNote } = convertForeignAmountToThb(rawAmt, curCode, getCachedFxRatesSync());
      finalAmt = thbAmount;
      if (fxNote) {
        finalNote = finalNote ? `${finalNote} ${fxNote}` : fxNote;
      }
    }

    list.push({
      id: Date.now().toString(),
      date: isNaN(selectedDate.getTime()) ? now.toISOString() : selectedDate.toISOString(),
      amount: finalAmt,
      receiver: recName,
      rawReceiver: recName,
      category: q.category || "📦 ทั่วไป",
      bank: chLabel,
      ref: "MANUAL-" + Date.now(),
      channel: chType,
      note: finalNote
    });
    Storage.saveData(list);
    return { handled: true, list, settings, toast: "✅ เพิ่มรายการแล้ว" };
  }

  if (q.action === "save_budget") {
    settings.monthlyBudget = Math.max(0, parseFloat(q.budget) || 0);
    Storage.saveSettings(settings);
    return { handled: true, list, settings, toast: "✅ บันทึกงบประมาณแล้ว" };
  }

  if (q.action === "save_privacy_mode") {
    settings.privacyMode = (q.privacyMode === "1" || q.privacyMode === "true");
    Storage.saveSettings(settings);
    return { handled: true, list, settings, toast: settings.privacyMode ? "🙈 ซ่อนตัวเลขแล้ว (รวม Widget)" : "👁️ แสดงตัวเลขปกติแล้ว" };
  }

  if (q.action === "add_custom_category") {
    const BUILTIN_CATS = ["🍔 อาหาร","🏪 สะดวกซื้อ","🚗 เดินทาง","🛒 ช้อปปิ้ง","💡 บิล","🎬 บันเทิง","💊 สุขภาพ","✈️ ท่องเที่ยว","🙏 ทำบุญ","🏠 ครอบครัว","📈 ลงทุน","🔄 โอนตัวเอง","📦 ทั่วไป"];
    const name = String(q.name || "").trim().slice(0, 32);
    if (!name) return { handled: true, list, settings, toast: "⚠️ กรุณาระบุชื่อหมวดหมู่" };
    const existing = Array.isArray(settings.customCategories) ? settings.customCategories : [];
    if (BUILTIN_CATS.includes(name) || existing.includes(name)) {
      return { handled: true, list, settings, toast: "⚠️ มีหมวดหมู่นี้อยู่แล้ว" };
    }
    settings.customCategories = existing.concat([name]).slice(0, 30);
    Storage.saveSettings(settings);
    return { handled: true, list, settings, toast: `✅ เพิ่มหมวดหมู่ "${name}" แล้ว` };
  }

  if (q.action === "delete_custom_category") {
    const BUILTIN_CATS = ["🍔 อาหาร","🏪 สะดวกซื้อ","🚗 เดินทาง","🛒 ช้อปปิ้ง","💡 บิล","🎬 บันเทิง","💊 สุขภาพ","✈️ ท่องเที่ยว","🙏 ทำบุญ","🏠 ครอบครัว","📈 ลงทุน","🔄 โอนตัวเอง","📦 ทั่วไป"];
    const name = String(q.name || "").trim();
    if (!name || BUILTIN_CATS.includes(name)) {
      return { handled: true, list, settings, toast: "⚠️ หมวดหมู่พื้นฐานของระบบไม่สามารถลบได้" };
    }
    const existing = Array.isArray(settings.customCategories) ? settings.customCategories : [];
    settings.customCategories = existing.filter(c => c !== name);
    let moved = 0;
    list.forEach(item => {
      if (item && item.category === name) {
        item.category = "📦 ทั่วไป";
        moved++;
      }
    });
    if (moved > 0) Storage.saveData(list);
    Storage.saveSettings(settings);
    return { handled: true, list, settings, toast: `🗑️ ลบหมวดหมู่ "${name}" แล้ว` };
  }

  if (q.action === "save_settings") {
    settings.monthlyBudget = Math.max(0, parseFloat(q.budget) || 0);
    if (q.ppId !== undefined) {
      const digits = String(q.ppId).replace(/\D/g, "");
      settings.promptPayId = (digits.length === 10 || digits.length === 13) ? digits : "";
    }
    if (q.ppName !== undefined) {
      settings.promptPayName = String(q.ppName).trim().slice(0, 60);
    }
    if (q.showWidgetQr !== undefined) {
      settings.showWidgetQr = (q.showWidgetQr === "1" || q.showWidgetQr === "true");
    }
    if (q.theme !== undefined) {
      settings.theme = (q.theme === "light" ? "light" : "dark");
    }
    if (q.cycleMode !== undefined) {
      settings.cycleMode = (q.cycleMode === "payday" ? "payday" : "calendar");
    }
    if (q.paydayDate !== undefined) {
      const pd = parseInt(q.paydayDate, 10);
      settings.paydayDate = (!isNaN(pd) && pd >= 1 && pd <= 31) ? pd : 1;
    }
    Storage.saveSettings(settings);
    return { handled: true, list, settings, toast: "✅ บันทึกการตั้งค่าแล้ว" };
  }

  if (q.action === "split_installment") {
    const target = list.find(x => x.id === q.id);
    const months = Math.min(60, Math.max(2, parseInt(q.months, 10) || 0));
    if (target && months >= 2 && Number(target.amount) > 0) {
      const totalCents = Math.round(Number(target.amount) * 100);
      const baseCents = Math.floor(totalCents / months);
      const remCents = totalCents - (baseCents * months);
      const baseDate = target.date ? safeDate(target.date) : new Date();
      const origDay = baseDate.getDate();
      const origNote = String(target.note || "").replace(/\s*•?\s*ผ่อน\s*\d+\/\d+/g, "").trim();
      const baseRef = target.ref || ("INST-" + Date.now());
      const nowStamp = Date.now();

      target.amount = baseCents / 100;
      target.note = origNote ? `${origNote} • ผ่อน 1/${months}` : `ผ่อน 1/${months}`;

      for (let mIdx = 1; mIdx < months; mIdx++) {
        const tgtYear = baseDate.getFullYear();
        const tgtMonth = baseDate.getMonth() + mIdx;
        const maxDay = new Date(tgtYear, tgtMonth + 1, 0).getDate();
        const instDate = new Date(
          tgtYear,
          tgtMonth,
          Math.min(origDay, maxDay),
          baseDate.getHours(),
          baseDate.getMinutes(),
          baseDate.getSeconds(),
          baseDate.getMilliseconds()
        );
        const instCents = (mIdx === months - 1) ? (baseCents + remCents) : baseCents;
        list.push({
          id: `${nowStamp}_${mIdx}`,
          date: instDate.toISOString(),
          amount: instCents / 100,
          receiver: target.receiver,
          rawReceiver: target.rawReceiver || target.receiver,
          category: target.category || "📦 ทั่วไป",
          bank: target.bank,
          ref: `${baseRef}-P${mIdx + 1}`,
          channel: target.channel || "slip",
          note: origNote ? `${origNote} • ผ่อน ${mIdx + 1}/${months}` : `ผ่อน ${mIdx + 1}/${months}`
        });
      }
      Storage.saveData(list);
      return { handled: true, list, settings, toast: `💳 แบ่งผ่อน ${months} งวดแล้ว` };
    }
    return { handled: true, list, settings, toast: "⚠️ ไม่สามารถแบ่งผ่อนรายการนี้ได้" };
  }

  if (q.action === "delete_merchant_rule") {
    if (q.key && settings.merchantMemory && settings.merchantMemory[q.key]) {
      delete settings.merchantMemory[q.key];
      Storage.saveSettings(settings);
    }
    return { handled: true, list, settings, toast: "🗑️ ลบกฎร้านค้าแล้ว" };
  }

  if (q.action === "clear_merchant_rules") {
    settings.merchantMemory = {};
    Storage.saveSettings(settings);
    return { handled: true, list, settings, toast: "🗑️ ล้างความจำร้านค้าแล้ว" };
  }

  if (q.action === "save_auto_archive") {
    settings.autoArchive18m = (q.autoArchive18m === "1" || q.autoArchive18m === "true");
    Storage.saveSettings(settings);
    return {
      handled: true,
      list,
      settings,
      toast: settings.autoArchive18m
        ? "✅ เปิด Auto Archive 18 เดือนแล้ว"
        : "✅ ปิด Auto Archive แล้ว (เก็บทั้งหมดใน DB)"
    };
  }

  if (q.action === "cleanup_old_records") {
    const res = Storage.cleanupOldRecords18Months(list);
    return {
      handled: true,
      list: res.kept,
      settings,
      toast: res.removedCount > 0
        ? `🗑️ ลบข้อมูลเก่ากว่า 18 เดือนแล้ว ${res.removedCount} รายการ`
        : "ไม่พบข้อมูลเก่ากว่า 18 เดือน"
    };
  }

  return { handled: false, list, settings, toast: "" };
}

async function main() {
  // Mode 2: Widget Presentation (ตรวจสอบก่อนเสมอเพื่อความรวดเร็วสูงสุดบน Home/Lock Screen)
  if (config && config.runsInWidget) {
    const [records, settings] = await Promise.all([Storage.loadData(), Storage.loadSettings()]);
    Script.setWidget(createWidget(records, settings));
    Script.complete();
    return;
  }

  const inputRawText = getIncomingText();
  const incomingImage = getIncomingImage();

  // Mode 1: Background Save จาก Shortcuts
  if (inputRawText) {
    const settings = await Storage.loadSettings();
    let effectiveInputText = inputRawText;

    let fxRates = null;
    if (/\b(?:JPY|CNY|RMB|USD|EUR|GBP|KRW|SGD|HKD|TWD|AUD|CHF|MYR|VND)\b|[¥€£₩\$]|เยน|หยวน|ดอลลาร์|ยูโร|ปอนด์|วอน/i.test(effectiveInputText)) {
      fxRates = await fetchFxRatesWithCache();
    }
    const parsed = parseInputData(effectiveInputText, settings, fxRates);
    if (parsed) {
      let data = await Storage.loadData();
      const isDuplicate = isDuplicateTransaction(data, parsed);

      if (!isDuplicate) {
        const suspectedDup = findSuspectedDuplicate(data, parsed);
        let finalNote = parsed.note || "";
        if (suspectedDup && !finalNote.includes("⚠️ อาจซ้ำ")) {
          finalNote = finalNote ? `⚠️ อาจซ้ำ • ${finalNote}` : "⚠️ อาจซ้ำ";
        }
        data.push({
          id: Date.now().toString(),
          date: parsed.date || new Date().toISOString(),
          amount: parsed.amount,
          receiver: parsed.receiver,
          rawReceiver: parsed.rawReceiver || parsed.receiver,
          category: parsed.category || "📦 ทั่วไป",
          bank: parsed.bank,
          ref: parsed.ref,
          channel: parsed.channel || "slip",
          note: finalNote
        });
        if (settings.autoArchive18m) {
          const archRes = await Storage.archiveOldRecordsIfNeeded(data, { persistActive: false });
          data = archRes.activeRecords;
        }
        Storage.saveData(data);

        try {
          const notif = new Notification();
          notif.title = `💸 บันทึกสำเร็จ [${parsed.bank}]`;
          notif.body = `${parsed.receiver} • ฿${parsed.amount.toFixed(2)}${finalNote ? " (" + finalNote + ")" : ""}`;
          notif.sound = "accept";
          notif.openURL = (typeof URLScheme !== "undefined") ? URLScheme.forRunningScript() : ("scriptable:///run/" + encodeURIComponent(Script.name()));
          await notif.schedule();
        } catch (e) {}
      } else if (settings.autoArchive18m) {
        await Storage.archiveOldRecordsIfNeeded(data, { persistActive: true });
      }
    } else {
      const voidAction = parseCardVoidAction(effectiveInputText, settings);
      if (voidAction) {
        let data = await Storage.loadData();
        const voidRes = applyCardVoidCancellation(data, voidAction);
        if (voidRes.cancelled && voidRes.removedRecord) {
          Storage.saveData(voidRes.records);
          try {
            const notif = new Notification();
            notif.title = `↩️ ยกเลิกรายการบัตรแล้ว [${voidRes.removedRecord.bank}]`;
            notif.body = `${voidRes.removedRecord.receiver} • ฿${Number(voidRes.removedRecord.amount).toFixed(2)}`;
            notif.sound = "default";
            notif.openURL = (typeof URLScheme !== "undefined") ? URLScheme.forRunningScript() : ("scriptable:///run/" + encodeURIComponent(Script.name()));
            await notif.schedule();
          } catch (e) {}
        }
      }
    }
    Script.complete();
    return;
  }

  // ป้องกัน Error "Presenting a configured web view is not supported":
  // หากถูกเรียกผ่าน Shortcuts เบื้องหลัง (Run In App: OFF / runsWithSiri) แล้วไม่มีข้อความส่งเข้ามา
  // (เช่น ไม่มีรูปสลิปในรอบ 1 วัน, รูปไม่มีตัวหนังสือ, หรือยังไม่ได้ผูกตัวแปร Extracted Text ในช่อง with)
  // ให้จบการทำงานแบบเงียบทันที ห้ามไหลลงไปเปิดหน้าต่าง WebView Dashboard เด็ดขาด
  const isBackgroundShortcutRun = Boolean(
    (config && config.runsWithSiri) ||
    (config && config.runsInApp === false && !config.runsInActionExtension) ||
    incomingImage
  );
  if (isBackgroundShortcutRun) {
    Script.complete();
    return;
  }

  let list = await Storage.loadData();
  let settings = await Storage.loadSettings();
  if (settings.autoArchive18m) {
    const startupArch = await Storage.archiveOldRecordsIfNeeded(list, { persistActive: true });
    list = startupArch.activeRecords;
  }

  // Process URL-scheme Action parameters (fallback / external deep-link invocations)
  if (args.queryParameters && args.queryParameters.action) {
    const q = args.queryParameters;

    if (q.action === "scan_latest") {
      Safari.open("shortcuts://run-shortcut?name=ScanSlipToApp");
      Script.complete();
      return;
    }

    if (q.action === "scan_picker") {
      Safari.open("shortcuts://run-shortcut?name=PickSlipToApp");
      Script.complete();
      return;
    }

    if (q.action === "import_ocr" && q.text) {
      let fxRates = null;
      if (/\b(?:JPY|CNY|RMB|USD|EUR|GBP|KRW|SGD|HKD|TWD|AUD|CHF|MYR|VND)\b|[¥€£₩\$]|เยน|หยวน|ดอลลาร์|ยูโร|ปอนด์|วอน/i.test(q.text)) {
        fxRates = await fetchFxRatesWithCache();
      }
      const parsedOcr = parseInputData(q.text, settings, fxRates);
      if (parsedOcr && !isDuplicateTransaction(list, parsedOcr)) {
        const suspectedDup = findSuspectedDuplicate(list, parsedOcr);
        let finalNote = parsedOcr.note || "";
        if (suspectedDup && !finalNote.includes("⚠️ อาจซ้ำ")) {
          finalNote = finalNote ? `⚠️ อาจซ้ำ • ${finalNote}` : "⚠️ อาจซ้ำ";
        }
        list.push({
          id: Date.now().toString(),
          date: parsedOcr.date || new Date().toISOString(),
          amount: parsedOcr.amount,
          receiver: parsedOcr.receiver,
          rawReceiver: parsedOcr.rawReceiver || parsedOcr.receiver,
          category: parsedOcr.category || "📦 ทั่วไป",
          bank: parsedOcr.bank,
          ref: parsedOcr.ref,
          channel: parsedOcr.channel || "slip",
          note: finalNote
        });
        if (settings.autoArchive18m) {
          const archRes = await Storage.archiveOldRecordsIfNeeded(list, { persistActive: false });
          list = archRes.activeRecords;
        }
        Storage.saveData(list);
        if (q.bg === "1") {
          try {
            const notif = new Notification();
            notif.title = `💸 บันทึกสำเร็จ [${parsedOcr.bank}]`;
            notif.body = `${parsedOcr.receiver} • ฿${parsedOcr.amount.toFixed(2)}${finalNote ? " (" + finalNote + ")" : ""}`;
            notif.sound = "accept";
            notif.openURL = (typeof URLScheme !== "undefined") ? URLScheme.forRunningScript() : ("scriptable:///run/" + encodeURIComponent(Script.name()));
            notif.nextTriggerDate = new Date(Date.now() + 1200);
            await notif.schedule();
          } catch (e) {}
        }
      }
      if (q.bg === "1") {
        try { if (typeof App !== "undefined" && App.close) App.close(); } catch (e) {}
        Script.complete();
        return;
      }
    }

    const syncRes = applySyncAction(q, list, settings);
    if (syncRes.handled) {
      if (syncRes.settings && syncRes.settings.autoArchive18m) {
        const postSyncArch = await Storage.archiveOldRecordsIfNeeded(syncRes.list, { persistActive: true });
        list = postSyncArch.activeRecords;
      } else {
        list = syncRes.list;
      }
      settings = syncRes.settings;
    } else if (q.action === "share_app_link") {
      try {
        await ShareSheet.present(["ชวนใช้ SlipDashboard ระบบจดรายจ่ายอัตโนมัติจากสลิปบน iPhone ฟรี 100% 👉 https://go.kohi.day/slip-dashboard"]);
      } catch (e) {}
    } else if (q.action === "open_kohi") {
      try {
        Safari.open("https://www.kohi.day");
      } catch (e) {}
    } else if (q.action === "export_json") {
      await handleExportJson(list, settings);
    } else if (q.action === "import_json") {
      const res = await handleImportJson(list, settings);
      list = res.list;
      settings = res.settings;
    }
  }

  // Mode 3: Interactive Dashboard UI (Live In-Place Bridge via new WebView() + shouldAllowRequest)
  // แก้ปัญหาคิว Scriptable ค้างตอน WebView เปิดอยู่: บันทึกลง Local + iCloud ทันทีที่แตะปุ่มในหน้าตั้งค่าโดยไม่ต้องรอปิดหน้าต่าง

  const autoOpenQr = Boolean(args.queryParameters && (args.queryParameters.openQr === "1" || args.queryParameters.action === "open_qr"));
  const canUseLiveBridge = (typeof WebView === "function") && !(config && config.runsWithSiri);
  if (canUseLiveBridge) {
    Promise.resolve().then(() => fetchFxRatesWithCache()).catch(() => {});
  }
  const html = buildDashboardHtml(list, settings, autoOpenQr, canUseLiveBridge);

  if (canUseLiveBridge) {
    const wv = new WebView();
    let cachedLatestScript = "";
    const pushSyncToClient = (toastMsg, actName) => {
      if (typeof wv.evaluateJavaScript !== "function") return;
      const safeList = JSON.stringify(list).replace(/<\//g, "<\\/");
      const safeSettings = JSON.stringify(settings).replace(/<\//g, "<\\/");
      const js = `window.__syncFromHost && window.__syncFromHost(${safeList}, ${safeSettings}, ${JSON.stringify(toastMsg || "")}, ${JSON.stringify(actName || "")});`;
      Promise.resolve().then(() => {
        try { wv.evaluateJavaScript(js, false); } catch (e) {}
      });
    };

    wv.shouldAllowRequest = (req) => {
      const url = (req && req.url) ? String(req.url) : "";
      if (url.indexOf("scriptable-action://") !== 0) return true;

      const q = parseQueryString(url);
      if (q.action === "scan_latest") {
        Safari.open("shortcuts://run-shortcut?name=ScanSlipToApp");
        return false;
      }
      if (q.action === "scan_picker") {
        Safari.open("shortcuts://run-shortcut?name=PickSlipToApp");
        return false;
      }
      if (q.action === "run_update_shortcut") {
        // FORK: UpdateSlipDashboard shortcut (downloads from kohi.day) disabled
        return false;
      }
      if (q.action === "reload_state") {
        Promise.resolve().then(async () => {
          try {
            const prevCount = Array.isArray(list) ? list.length : 0;
            const [loadedList, freshSettings] = await Promise.all([Storage.loadData(), Storage.loadSettings()]);
            let freshList = loadedList;
            if (freshSettings && freshSettings.autoArchive18m) {
              const arch = await Storage.archiveOldRecordsIfNeeded(loadedList, { persistActive: true });
              freshList = arch.activeRecords;
            }
            const addedDiff = (Array.isArray(freshList) ? freshList.length : 0) - prevCount;
            const changed = JSON.stringify(freshList) !== JSON.stringify(list) || JSON.stringify(freshSettings) !== JSON.stringify(settings);
            if (changed) {
              list = freshList;
              settings = freshSettings;
              const msg = addedDiff > 0 ? `✨ ซิงค์รายการใหม่ +${addedDiff} รายการ` : "";
              pushSyncToClient(msg, "reload_state");
            }
          } catch (e) {}
        });
        return false;
      }
      if (q.action === "open_kohi") {
        try { Safari.open("https://www.kohi.day"); } catch (e) {}
        return false;
      }
      if (q.action === "open_update_web") {
        try { Safari.open("https://www.kohi.day/slip-dashboard/"); } catch (e) {}
        return false;
      }
      if (q.action === "open_fb_group") {
        try { Safari.open("https://www.facebook.com/groups/2242791877115762"); } catch (e) {}
        return false;
      }
      if (q.action === "open_fb_faq") {
        try { Safari.open("https://www.facebook.com/share/p/1DR8HM1B7V/"); } catch (e) {}
        return false;
      }
      if (q.action === "open_feedback_form") {
        if (q.url) {
          // FORK: opening arbitrary URLs disabled
        }
        return false;
      }
      if (q.action === "check_update") {
        Promise.resolve().then(async () => {
          let payload = { ok: false, current: APP_VERSION, latest: "", hasUpdate: false, error: "" };
          try {
            if (!UPDATE_SCRIPT_URL) throw new Error("update disabled in fork"); const req = new Request(UPDATE_SCRIPT_URL + "?t=" + Date.now());
            req.timeoutInterval = 12;
            const codeText = await req.loadString();
            const latest = extractVersionFromScriptHeader(codeText);
            if (latest) {
              cachedLatestScript = codeText;
              payload = {
                ok: true,
                current: APP_VERSION,
                latest,
                hasUpdate: compareSemver(latest, APP_VERSION) > 0,
                error: ""
              };
            } else {
              payload.error = "ไม่พบเลขเวอร์ชันในไฟล์ต้นทาง";
            }
          } catch (e) {
            payload.error = "เชื่อมต่อไม่ได้ กรุณาเช็กอินเทอร์เน็ต";
          }
          const js = `window.__onUpdateCheckResult && window.__onUpdateCheckResult(${JSON.stringify(payload)});`;
          try { wv.evaluateJavaScript(js, false); } catch (e) {}
        });
        return false;
      }
      if (q.action === "copy_update_code") {
        Promise.resolve().then(async () => {
          let payload = { ok: false, latest: "", error: "" };
          try {
            if (!cachedLatestScript) {
              if (!UPDATE_SCRIPT_URL) throw new Error("update disabled in fork"); const req = new Request(UPDATE_SCRIPT_URL + "?t=" + Date.now());
              req.timeoutInterval = 15;
              cachedLatestScript = await req.loadString();
            }
            if (cachedLatestScript && cachedLatestScript.length > 500) {
              Pasteboard.copyString(cachedLatestScript);
              payload = { ok: true, latest: extractVersionFromScriptHeader(cachedLatestScript) || APP_VERSION, error: "" };
            } else {
              payload.error = "โหลดโค้ดไม่สำเร็จ";
            }
          } catch (e) {
            payload.error = "คัดลอกโค้ดไม่สำเร็จ กรุณาลองใหม่";
          }
          const js = `window.__onUpdateCodeCopied && window.__onUpdateCodeCopied(${JSON.stringify(payload)});`;
          try { wv.evaluateJavaScript(js, false); } catch (e) {}
        });
        return false;
      }
      if (q.action === "share_app_link") {
        Promise.resolve().then(async () => {
          try {
            await ShareSheet.present(["ชวนใช้ SlipDashboard ระบบจดรายจ่ายอัตโนมัติจากสลิปบน iPhone ฟรี 100% 👉 https://go.kohi.day/slip-dashboard"]);
          } catch (e) {}
        });
        return false;
      }
      if (q.action === "save_tip_qr") {
        Promise.resolve().then(async () => {
          try {
            const amt = Number(q.amount || 0);
            const payload = buildDevTipPromptPayPayload(amt);
            const grid = encodeQrMatrix(payload);
            const n = grid.length;
            const ctx = new DrawContext();
            ctx.size = new Size(600, 740);
            ctx.opaque = true;
            ctx.setFillColor(Color.white());
            ctx.fillRect(new Rect(0, 0, 600, 740));

            ctx.setTextAlignedCenter();
            ctx.setTextColor(new Color("#0F172A"));
            ctx.setFont(Font.boldSystemFont(28));
            ctx.drawTextInRect("PromptPay • SlipDashboard", new Rect(24, 34, 552, 38));

            ctx.setTextColor(new Color("#64748B"));
            ctx.setFont(Font.mediumSystemFont(20));
            ctx.drawTextInRect("☕ เลี้ยงกาแฟทีมพัฒนา", new Rect(24, 76, 552, 28));

            const qrSize = 440;
            const startX = (600 - qrSize) / 2;
            const startY = 128;
            const cell = qrSize / n;
            ctx.setFillColor(new Color("#0F172A"));
            for (let r = 0; r < n; r++) {
              for (let c = 0; c < n; c++) {
                if (grid[r][c]) {
                  ctx.fillRect(new Rect(startX + c * cell, startY + r * cell, Math.ceil(cell), Math.ceil(cell)));
                }
              }
            }

            const tierLabel = amt > 0 ? `ยอดสนับสนุน ฿${amt.toFixed(2)}` : "สแกนแล้วระบุยอดตามใจได้เลย";
            ctx.setTextColor(new Color("#0284C7"));
            ctx.setFont(Font.boldSystemFont(26));
            ctx.drawTextInRect(tierLabel, new Rect(24, 594, 552, 36));

            ctx.setTextColor(new Color("#94A3B8"));
            ctx.setFont(Font.regularSystemFont(18));
            ctx.drawTextInRect("เปิดแอปธนาคาร → สแกน QR → เลือกรูปจากอัลบั้ม", new Rect(24, 646, 552, 28));

            const img = ctx.getImage();
            let saved = false;
            try {
              if (typeof Photos !== "undefined" && Photos.save) {
                Photos.save(img);
                saved = true;
              }
            } catch (e) {}
            if (saved) {
              try {
                const okAlert = new Alert();
                okAlert.title = "บันทึก QR สำเร็จแล้ว";
                okAlert.message = "เปิดแอปธนาคาร → สแกน QR → เลือกรูปจากอัลบั้มได้เลยครับ";
                okAlert.addAction("ตกลง");
                await okAlert.presentAlert();
              } catch (e) {}
            } else {
              await ShareSheet.present([img]);
            }
            const js = `window.__onTipQrSaved && window.__onTipQrSaved(${saved ? "true" : "false"});`;
            try { wv.evaluateJavaScript(js, false); } catch (e) {}
          } catch (e) {
            try { wv.evaluateJavaScript("window.__onTipQrSaved && window.__onTipQrSaved(false, true);", false); } catch (e2) {}
          }
        });
        return false;
      }
      if (q.action === "ack_announcement") {
        try {
          const annDate = String(q.date || "").trim();
          if (annDate) Keychain.set("slip_seen_announcement_date", annDate);
        } catch (e) {}
        return false;
      }
      if (q.action === "backup_old_records") {
        Promise.resolve().then(async () => {
          const ok = await handleBackupOldRecords18Months(list, settings);
          if (ok) {
            try { wv.evaluateJavaScript("window.__onRetentionBackupDone && window.__onRetentionBackupDone();", false); } catch (e) {}
          }
        });
        return false;
      }
      if (q.action === "export_json") {
        Promise.resolve().then(async () => {
          try { await handleExportJson(list, settings); } catch (e) {}
        });
        return false;
      }
      if (q.action === "import_json") {
        Promise.resolve().then(async () => {
          try {
            const res = await handleImportJson(list, settings);
            list = res.list;
            settings = res.settings;
            pushSyncToClient("✅ นำเข้าข้อมูลสำเร็จ", "import_json");
          } catch (e) {}
        });
        return false;
      }

      const syncRes = applySyncAction(q, list, settings);
      if (syncRes.handled) {
        list = syncRes.list;
        settings = syncRes.settings;
        Promise.resolve().then(async () => {
          if (settings.autoArchive18m) {
            const arch = await Storage.archiveOldRecordsIfNeeded(list, { persistActive: true });
            if (arch.archivedCount > 0) {
              list = arch.activeRecords;
              pushSyncToClient(syncRes.toast + ` (แยกเก็บ Archive ${arch.archivedCount} รายการ)`, q.action);
              return;
            }
          }
          pushSyncToClient(syncRes.toast, q.action);
        });
      }
      return false;
    };

    try {
      await wv.loadHTML(html, "https://localhost/?t=" + Date.now());
      fetchDeveloperAnnouncement(wv, settings, list.length); // Non-blocking (ไม่ขวางการเปิด Dashboard)
      await wv.present(true);
    } catch (presentErr) {
      // Fallback กรณีรันใน Extension ที่ไม่รองรับ wv.present()
      if (!(config && config.runsWithSiri)) {
        try { await WebView.loadHTML(html, "https://localhost/?t=" + Date.now(), null, true); } catch (e2) {}
      }
    }
  } else if (!(config && config.runsWithSiri)) {
    try {
      await WebView.loadHTML(html, "https://localhost/?t=" + Date.now(), null, true);
    } catch (e) {}
  }
  Script.complete();
}

// --------------------------------------------------------
// 6. Full Interactive Dashboard UI (v6.14.0)
// --------------------------------------------------------

function buildDashboardHtml(records, settings, autoOpenQr = false, useLiveBridge = false) {
  const dataJson = JSON.stringify(records || []).replace(/<\//g, "<\\/");
  const settingsJson = JSON.stringify(settings || { monthlyBudget: 0, merchantMemory: {}, promptPayId: "", promptPayName: "", showWidgetQr: true, theme: "dark" }).replace(/<\//g, "<\\/");
  const fxRatesJson = JSON.stringify(getCachedFxRatesSync());
  const initialTheme = (settings && settings.theme === "light") ? "light" : "dark";
  const todayDateStr = toLocalYMD(new Date());
  const scriptName = Script.name();
  const sharedQrClientFns = [
    cleanDigitsOnly,
    isValidThaiNationalId,
    validatePromptPayId,
    formatPromptPayDisplay,
    crc16CcittFalse,
    emvTlv,
    buildPromptPayPayload,
    buildDevTipPromptPayPayload,
    encodeQrMatrix,
    normalizeCycleConfig,
    getBillingCycleForKey,
    getBillingCycleKeyForDate,
    matchesQuickFilter,
    computeInsightsMetrics,
    buildSmartPaydayQuote
  ].map(fn => fn.toString()).join("\n\n    ");

  return `
<!DOCTYPE html>
<html lang="th" data-theme="${initialTheme}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
  <title>Personal Finance OS v6.14.0</title>
  <style>
    *, *:before, *:after { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      width: 100%; max-width: 100%; overflow-x: hidden;
      -webkit-text-size-adjust: 100%;
      touch-action: pan-x pan-y;
    }
    body {
      margin: 0; padding: env(safe-area-inset-top, 20px) 14px env(safe-area-inset-bottom, 20px) 14px;
      background: #12141A; color: #F8FAFC; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      -webkit-user-select: none; user-select: none;
    }
    input, textarea { -webkit-user-select: text; user-select: text; }
    button, a, input, textarea, summary, .card, .budget-card, .bar-col, .chip, .cat-pill {
      touch-action: manipulation;
    }
    .header { padding: 8px 0 10px; display: flex; justify-content: space-between; align-items: center; flex-wrap: nowrap; gap: 6px; }
    .header h1 {
      margin: 0; font-size: 16.5px; font-weight: 800; letter-spacing: -0.2px; color: #F1F5F9;
      display: flex; align-items: center; gap: 5px; white-space: nowrap; min-width: 0;
    }
    .ver-pill {
      font-size: 8.5px; font-weight: 700; color: #38BDF8; background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(56, 189, 248, 0.25); padding: 1.5px 5.5px; border-radius: 99px;
      white-space: nowrap; flex-shrink: 0;
    }
    .header-actions { display: flex; gap: 5px; align-items: center; flex-shrink: 0; }
    .btn-icon {
      display: inline-flex; align-items: center; justify-content: center; gap: 3.5px;
      background: #1F232D; border: 1px solid #2B303E; color: #E2E8F0; font-size: 11px;
      font-weight: 600; line-height: 1.1; padding: 6px 8.5px; border-radius: 8px;
      cursor: pointer; white-space: nowrap; flex-shrink: 0;
    }
    .btn-icon.accent { background: rgba(56, 189, 248, 0.1); color: #38BDF8; border-color: rgba(56, 189, 248, 0.35); font-weight: 700; }
    .btn-icon svg { width: 12px; height: 12px; flex-shrink: 0; display: block; }
    @media (max-width: 355px) {
      .header h1 { font-size: 15px; }
      .ver-pill { display: none; }
      .btn-icon { font-size: 10.5px; padding: 5.5px 7px; }
    }

    /* Month Switcher Bar */
    .month-bar {
      display: flex; align-items: center; justify-content: space-between;
      background: #181B24; border: 1px solid #252A38; border-radius: 10px;
      padding: 6px 8px; margin-bottom: 8px;
    }
    .btn-month-nav {
      background: #212634; border: 1px solid #2E3547; color: #CBD5E1;
      width: 28px; height: 26px; border-radius: 7px; font-size: 13px; font-weight: 700;
      cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0;
    }
    .btn-month-nav:disabled { opacity: 0.35; cursor: default; }
    .month-label-wrap { display: flex; align-items: center; justify-content: center; gap: 5px; font-size: 11.5px; font-weight: 700; color: #F1F5F9; flex: 1; min-width: 0; padding: 0 4px; }
    #selected-month-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .btn-jump-today {
      background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.35);
      color: #38BDF8; font-size: 9.5px; font-weight: 700; padding: 2px 7px; border-radius: 99px; cursor: pointer;
      white-space: nowrap; flex-shrink: 0;
    }

    .summary-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px; }
    .card { background: #1A1D26; padding: 11px 12px; border-radius: 12px; border: 1px solid #282C37; }
    .card-title { font-size: 10px; color: #8E95A5; margin-bottom: 3px; font-weight: 600; }
    .card-val { font-size: 17px; font-weight: 800; color: #F87171; }
    .card-val.month { color: #38BDF8; }
    .card-sub { font-size: 9.5px; color: #64748B; margin-top: 3px; font-weight: 600; }
    .mom-up { color: #F87171; }
    .mom-down { color: #10B981; }

    /* Budget Bar Card */
    .budget-card {
      background: #161921; border: 1px solid #232733; border-radius: 11px;
      padding: 9px 12px; margin-bottom: 10px; cursor: pointer;
    }
    .budget-top { display: flex; justify-content: space-between; align-items: center; font-size: 10.5px; margin-bottom: 5px; gap: 6px; }
    .budget-lbl { font-weight: 700; color: #E2E8F0; }
    .budget-safe { font-weight: 700; font-size: 10px; }
    .budget-track { width: 100%; height: 6px; background: #222633; border-radius: 99px; overflow: hidden; }
    .budget-fill {
      height: 100%; border-radius: 99px; position: relative; overflow: hidden;
      transform-origin: left center;
      transition: width 0.4s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.25s ease;
    }
    .budget-fill.animate-slide { animation: budgetSlideIn 0.52s cubic-bezier(0.22, 1, 0.36, 1) both; }
    .budget-fill.warn-shimmer::after {
      content: ""; position: absolute; inset: 0;
      background: linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.42) 50%, transparent 100%);
      transform: translateX(-100%);
      animation: budgetShimmer 2.4s ease-in-out infinite;
    }
    .budget-fill.over-pulse { animation: budgetPulse 2s ease-in-out infinite; }
    .budget-fill.animate-slide.over-pulse { animation: budgetSlideIn 0.52s cubic-bezier(0.22, 1, 0.36, 1) both, budgetPulse 2s 0.55s ease-in-out infinite; }
    @keyframes budgetSlideIn {
      from { transform: scaleX(0); }
      to { transform: scaleX(1); }
    }
    @keyframes budgetShimmer {
      0% { transform: translateX(-100%); }
      45%, 100% { transform: translateX(220%); }
    }
    @keyframes budgetPulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.7; }
    }
    .budget-empty-prompt {
      display: flex; justify-content: space-between; align-items: center;
      font-size: 10.5px; color: #94A3B8; font-weight: 600;
    }

    .cat-box {
      background: #161921; border: 1px solid #232733; border-radius: 12px;
      padding: 10px 12px; margin-bottom: 10px;
    }
    .cat-header { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 8px; transition: margin-bottom 0.24s ease; }
    .cat-title-btn {
      display: inline-flex; align-items: center; gap: 4px; background: transparent; border: none;
      padding: 2px 0; cursor: pointer; min-width: 0; color: inherit;
    }
    .cat-title { font-size: 10px; font-weight: 700; color: #8E95A5; text-transform: uppercase; margin-bottom: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cat-chevron { font-size: 10px; color: #8E95A5; transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1); flex-shrink: 0; }
    .cat-box.is-collapsed .cat-header { margin-bottom: 0; }
    .cat-box.is-collapsed .cat-chevron, .chart-box.is-collapsed .cat-chevron { transform: rotate(-90deg); }
    .cat-collapsed-preview {
      display: none; align-items: center; justify-content: space-between; gap: 8px;
      margin-top: 6px; padding-top: 6px; border-top: 1px dashed #252A36;
      font-size: 10.5px; color: #CBD5E1; font-weight: 600;
    }
    .cat-collapsed-preview strong { color: #38BDF8; font-weight: 700; }
    .cat-box.is-collapsed .cat-collapsed-preview.has-data { display: flex; }
    .cat-collapse-wrap {
      display: grid; grid-template-rows: 1fr; opacity: 1;
      transition: grid-template-rows 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
    }
    .cat-box.is-collapsed .cat-collapse-wrap, .chart-box.is-collapsed .cat-collapse-wrap { grid-template-rows: 0fr; opacity: 0; }
    .cat-collapse-inner { overflow: hidden; min-height: 0; }
    .cat-list { display: flex; flex-direction: column; gap: 5px; }
    .cat-row { display: flex; align-items: center; justify-content: space-between; font-size: 11px; }
    .cat-name { color: #E2E8F0; width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .cat-bar-wrap { flex: 1; height: 5px; background: #20242F; border-radius: 3px; margin: 0 8px; overflow: hidden; }
    .cat-bar-inner { height: 100%; background: #38BDF8; border-radius: 3px; transform-origin: left center; }
    .cat-bar-inner.animate-bar { animation: catBarFill 0.42s cubic-bezier(0.22, 1, 0.36, 1) both; }
    @keyframes catBarFill {
      from { transform: scaleX(0); opacity: 0.4; }
      to { transform: scaleX(1); opacity: 1; }
    }
    .cat-amt { color: #94A3B8; font-weight: 600; min-width: 72px; text-align: right; }
    .cat-invest-summary {
      margin-top: 7px; padding-top: 6px; border-top: 1px dashed #262C3A;
      display: flex; align-items: center; justify-content: space-between;
      font-size: 10.5px; color: #34D399; font-weight: 700;
    }

    .chart-box {
      background: #161921; border: 1px solid #232733; border-radius: 12px;
      padding: 12px; margin-bottom: 10px;
    }
    .chart-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: nowrap; gap: 6px; margin-bottom: 10px; }
    .chart-title { font-size: 11px; font-weight: 700; color: #E2E8F0; white-space: nowrap; }
    .chart-title.invest { color: #34D399; }
    .chart-controls { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .tab-group { display: flex; background: #20242F; padding: 2px; border-radius: 6px; gap: 2px; }
    .tab-btn {
      background: transparent; border: none; color: #94A3B8;
      font-size: 10px; font-weight: 600; padding: 3px 7px; border-radius: 5px; cursor: pointer; white-space: nowrap;
    }
    .tab-btn.active { background: #38BDF8; color: #0B0F19; font-weight: 700; }
    .tab-btn.invest.active { background: #10B981; color: #052E16; font-weight: 700; }

    .bars-container {
      display: flex; align-items: flex-end; justify-content: space-between;
      height: 95px; padding: 6px 2px 0; gap: 4px; border-bottom: 1px solid #20242F;
    }
    .bar-col { flex: 1; display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; cursor: pointer; }
    .bar-val-tip { font-size: 8px; color: #94A3B8; margin-bottom: 2px; font-weight: 600; min-height: 12px; }
    .bar-stick {
      width: 100%; max-width: 18px; min-height: 4px; border-radius: 4px 4px 1px 1px;
      background: linear-gradient(180deg, #38BDF8, rgba(56, 189, 248, 0.25));
      transform-origin: bottom center;
    }
    .bars-container.animate-bars .bar-stick {
      animation: barRise 0.42s cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    @keyframes barRise {
      from { opacity: 0.25; transform: scaleY(0.08); }
      to { opacity: 1; transform: scaleY(1); }
    }
    .bar-stick.today { background: linear-gradient(180deg, #F87171, rgba(248, 113, 113, 0.25)); }
    .bar-stick.invest { background: linear-gradient(180deg, #10B981, rgba(16, 185, 129, 0.25)); }
    .bar-stick.invest.today { background: linear-gradient(180deg, #34D399, rgba(52, 211, 153, 0.35)); }
    .bar-label { font-size: 8.5px; color: #64748B; margin-top: 4px; text-align: center; white-space: nowrap; }

    .actions-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px; }
    .btn-action {
      background: #10B981; color: #FFF; border: none; padding: 11px 10px;
      border-radius: 10px; font-size: 12px; font-weight: 700; cursor: pointer;
      display: flex; align-items: center; justify-content: center; gap: 6px;
    }
    .btn-action.picker { background: #6366F1; }
    .btn-action.manual { background: #F59E0B; color: #1E293B; }
    .btn-action:active { opacity: 0.85; }
    .btn-action:focus-visible, .btn-icon:focus-visible, .btn-month-nav:focus-visible, .tab-btn:focus-visible, .chip:focus-visible, .cat-btn:focus-visible, .btn-scope:focus-visible {
      outline: 2px solid #38BDF8; outline-offset: 2px;
    }

    /* Inline Quick Add Drawer */
    .quick-drawer {
      display: none; background: #1C202B; border: 1px solid #334155; border-radius: 12px;
      padding: 12px; margin-bottom: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.3); width: 100%;
    }
    .quick-drawer.open {
      display: block;
      animation: drawerSpringIn 0.28s cubic-bezier(0.32, 0.72, 0, 1) both;
    }
    @keyframes drawerSpringIn {
      from { opacity: 0; transform: translateY(-8px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .drawer-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    .drawer-title { font-size: 13px; font-weight: 700; color: #F59E0B; }
    .btn-close-drawer { background: transparent; border: none; color: #94A3B8; font-size: 12px; cursor: pointer; }

    .form-group { text-align: left; margin-bottom: 10px; width: 100%; }
    .form-lbl { font-size: 9.5px; font-weight: 700; color: #8E95A5; text-transform: uppercase; margin-bottom: 3px; display: block; }
    .form-input {
      width: 100%; max-width: 100%; min-width: 0; display: block;
      background: #12141A; border: 1px solid #2B303E; border-radius: 7px;
      padding: 8px 10px; color: #FFF; font-size: 13px; outline: none; transition: border 0.2s;
      -webkit-appearance: none; appearance: none;
    }
    .form-input::placeholder { color: #64748B; font-size: 11.5px; }
    .form-input:focus-visible { border-color: #38BDF8; }

    .select-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; margin-top: 3px; }
    #edit-item-cat-grid {
      max-height: 100px; overflow-y: auto; padding-right: 3px;
      -webkit-overflow-scrolling: touch; scrollbar-width: thin;
      scrollbar-color: #3B4254 transparent;
    }
    #edit-item-cat-grid::-webkit-scrollbar { width: 4px; }
    #edit-item-cat-grid::-webkit-scrollbar-track { background: transparent; }
    #edit-item-cat-grid::-webkit-scrollbar-thumb { background: #3B4254; border-radius: 4px; }
    html[data-theme="light"] #edit-item-cat-grid { scrollbar-color: #CBD5E1 transparent; }
    html[data-theme="light"] #edit-item-cat-grid::-webkit-scrollbar-thumb { background: #CBD5E1; }
    .cat-btn {
      background: #12141A; border: 1px solid #2B303E; color: #94A3B8;
      padding: 7px 2px; border-radius: 6px; font-size: 10px; font-weight: 600; cursor: pointer; text-align: center;
    }
    .cat-btn.active { border-color: #38BDF8; color: #38BDF8; background: rgba(56, 189, 248, 0.15); }

    .search-row { display: flex; gap: 6px; margin-bottom: 6px; width: 100%; }
    .search-input {
      flex: 1; min-width: 0; background: #1A1D26; border: 1px solid #282C37; border-radius: 8px;
      padding: 7px 10px; color: #FFF; font-size: 12px; outline: none;
      -webkit-appearance: none; appearance: none;
    }
    .search-input::placeholder { color: #64748B; font-size: 11px; }
    .search-input:focus-visible { border-color: #38BDF8; }
    .btn-scope {
      background: #1A1D26; border: 1px solid #282C37; color: #94A3B8;
      padding: 0 9px; border-radius: 8px; font-size: 10px; font-weight: 700; white-space: nowrap; cursor: pointer;
    }
    .btn-scope.all { border-color: #38BDF8; color: #38BDF8; background: rgba(56, 189, 248, 0.12); }

    .chips-scroll { display: flex; gap: 5px; overflow-x: auto; padding-bottom: 4px; margin-bottom: 8px; }
    .chips-scroll::-webkit-scrollbar { display: none; }
    .chip {
      background: #1A1D26; border: 1px solid #282C37; color: #8E95A5;
      padding: 4px 8px; border-radius: 16px; font-size: 10px; font-weight: 600; white-space: nowrap; cursor: pointer;
    }
    .chip.active { background: #38BDF8; color: #0B0F19; font-weight: 700; border-color: #38BDF8; }

    .list-title { font-size: 11px; font-weight: 700; color: #8E95A5; margin-bottom: 6px; text-transform: uppercase; }
    .tx-list { display: flex; flex-direction: column; gap: 6px; padding-bottom: 24px; }

    .tx-item {
      background: #171A22; border: 1px solid #232733; padding: 10px; border-radius: 10px;
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      transition: transform 0.14s cubic-bezier(0.22, 1, 0.36, 1), border-color 0.2s ease;
    }
    .tx-item.stagger-in {
      animation: txFadeUp 0.3s cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    .tx-item.is-new {
      border-color: rgba(56, 189, 248, 0.45);
      background: linear-gradient(90deg, rgba(56, 189, 248, 0.08), #171A22 55%);
    }
    @keyframes txFadeUp {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .tx-name-row { display: flex; align-items: center; gap: 5px; min-width: 0; }
    .tx-badge-new {
      flex-shrink: 0; font-size: 8.5px; font-weight: 800; padding: 1.5px 5px; border-radius: 99px;
      background: rgba(56, 189, 248, 0.2); color: #38BDF8; border: 1px solid rgba(56, 189, 248, 0.4);
      animation: newBadgeGlow 2.2s ease-in-out infinite;
    }
    .tx-badge-rec {
      flex-shrink: 0; font-size: 8.5px; font-weight: 700; padding: 1px 5px; border-radius: 99px;
      background: rgba(167, 139, 250, 0.16); color: #C4B5FD; border: 1px solid rgba(167, 139, 250, 0.35);
    }
    @keyframes newBadgeGlow {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.78; transform: scale(0.97); }
    }
    .btn-icon, .btn-action, .btn-month-nav, .tab-btn, .chip, .cat-btn, .btn-edit, .btn-del, .cat-pill, .card, .budget-card {
      transition: transform 0.12s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.12s ease;
    }
    .btn-icon:active, .btn-action:active, .btn-month-nav:active, .tab-btn:active, .chip:active, .cat-btn:active, .btn-edit:active, .btn-del:active, .cat-pill:active, .card:active, .budget-card:active {
      transform: scale(0.96);
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: 0.01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.01ms !important;
      }
    }
    .tx-left-group { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }

    .tx-badge-col {
      display: flex; flex-direction: column; align-items: flex-start; gap: 3px;
      width: 82px; flex-shrink: 0;
    }
    .bank-badge {
      font-size: 9px; font-weight: 700; padding: 2px 5px; border-radius: 4px;
      text-align: center; width: fit-content; max-width: 100%;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .b-kbank { background: rgba(16, 185, 129, 0.2); color: #10B981; }
    .b-ktb { background: rgba(56, 189, 248, 0.2); color: #38BDF8; }
    .b-scb { background: rgba(168, 85, 247, 0.2); color: #C084FC; }
    .b-bbl { background: rgba(59, 130, 246, 0.2); color: #3B82F6; }
    .b-ttb { background: rgba(249, 115, 22, 0.2); color: #F97316; }
    .b-bay { background: rgba(234, 179, 8, 0.2); color: #EAB308; }
    .b-uob { background: rgba(225, 29, 72, 0.2); color: #FB7185; }
    .b-gsb { background: rgba(236, 72, 153, 0.2); color: #F472B6; }
    .b-kkp { background: rgba(129, 140, 248, 0.2); color: #818CF8; }
    .b-clicx { background: rgba(6, 182, 212, 0.2); color: #22D3EE; }
    .b-card { background: rgba(245, 158, 11, 0.2); color: #F59E0B; }
    .b-cash { background: rgba(251, 146, 60, 0.2); color: #FB923C; }
    .b-other { background: rgba(148, 163, 184, 0.2); color: #94A3B8; }

    .cat-pill {
      font-size: 8px; background: #232733; color: #CBD5E1;
      padding: 1px 4px; border-radius: 4px; border: 1px solid #333947;
      cursor: pointer; white-space: nowrap; max-width: 100%;
      overflow: hidden; text-overflow: ellipsis;
    }

    .tx-main-col { min-width: 0; flex: 1; }
    .tx-name {
      font-size: 13px; font-weight: 600; color: #F1F5F9;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .tx-meta-row { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-top: 2px; }
    .tx-time { font-size: 9px; color: #64748B; }
    .tx-note {
      font-size: 9.5px; color: #38BDF8; margin-top: 2px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }

    .tx-right-col { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
    .tx-amount { font-size: 13px; font-weight: 700; color: #F87171; margin-right: 1px; }
    .tx-amount.invest { color: #34D399; }
    .btn-more {
      background: rgba(148, 163, 184, 0.14); border: 1px solid rgba(148, 163, 184, 0.28);
      color: var(--text-secondary); border-radius: 7px; padding: 4px 7px; font-size: 11px;
      font-weight: 700; cursor: pointer; line-height: 1;
    }
    .tx-action-list { display: flex; flex-direction: column; gap: 7px; margin-top: 8px; }
    .tx-action-btn {
      width: 100%; padding: 10px 12px; border-radius: 10px; font-size: 12.5px; font-weight: 700;
      border: 1px solid var(--border-subtle); background: var(--surface-card); color: var(--text-primary);
      cursor: pointer; display: flex; align-items: center; gap: 8px; text-align: left;
    }
    .tx-action-btn.danger {
      background: rgba(239, 68, 68, 0.12); border-color: rgba(239, 68, 68, 0.35); color: #F87171;
    }
    .btn-dup {
      background: rgba(16, 185, 129, 0.14); border: 1px solid rgba(16, 185, 129, 0.3);
      color: #34D399; border-radius: 6px; padding: 4px 6px; font-size: 10px; cursor: pointer;
    }
    .btn-edit {
      background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.3);
      color: #38BDF8; border-radius: 6px; padding: 4px 6px; font-size: 10px; cursor: pointer;
    }
    .btn-del {
      background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.3);
      color: #EF4444; border-radius: 6px; padding: 4px 6px; font-size: 10px; cursor: pointer;
    }
    .quick-dup-wrap { display:none; margin-bottom:7px; }
    .quick-dup-wrap.show { display:block; }
    .quick-dup-scroll { display:flex; gap:5px; overflow-x:auto; padding-bottom:2px; scrollbar-width:none; }
    .quick-dup-scroll::-webkit-scrollbar { display:none; }
    .quick-dup-chip {
      flex:0 0 auto; font-size:10px; font-weight:600; padding:4px 8px; border-radius:99px;
      border:1px solid rgba(56,189,248,0.3); background:rgba(56,189,248,0.1); color:var(--text-primary);
      cursor:pointer; white-space:nowrap;
    }
    .quick-dup-chip:active { opacity:0.75; transform:scale(0.97); }
    .daterange-bar {
      display:none; align-items:center; gap:6px; margin-bottom:8px; padding:7px 9px;
      border-radius:10px; border:1px solid var(--border-subtle); background:var(--surface-card);
      font-size:10.5px; flex-wrap:wrap;
    }
    .daterange-bar.show { display:flex; }
    .daterange-bar input[type="date"] {
      flex:1; min-width:105px; font-size:11px; padding:5px 7px; border-radius:7px;
      border:1px solid var(--border-subtle); background:var(--bg-body); color:var(--text-primary);
    }
    .list-header-row {
      display:flex; align-items:center; justify-content:space-between; gap:8px; margin:12px 0 8px;
    }
    .list-header-row .list-title { margin:0; }
    .btn-export-filtered {
      font-size:10px; font-weight:700; padding:4px 9px; border-radius:8px;
      border:1px solid rgba(56,189,248,0.35); background:rgba(56,189,248,0.12); color:#38BDF8;
      cursor:pointer; white-space:nowrap;
    }
    .btn-export-filtered:disabled { opacity:0.4; cursor:default; }
    .empty { text-align: center; color: #64748B; font-size: 12px; padding: 20px 0; }
    .btn-load-more-wrap { text-align: center; margin: 12px 0 6px 0; }
    .btn-load-more {
      background: #1E293B; color: #38BDF8; border: 1px solid #334155;
      padding: 8px 18px; border-radius: 8px; font-size: 11px; font-weight: 600;
      cursor: pointer; transition: all 0.2s; width: 100%; max-width: 220px;
    }
    .btn-load-more:active { background: #334155; opacity: 0.85; }
    .tx-footer-note { text-align: center; font-size: 10px; color: #64748B; margin: 10px 0 18px 0; }

    /* Native <dialog> Modals with Light-Dismiss */
    dialog.app-dialog {
      background: #1C202B; border: 1px solid #2E3342; border-radius: 14px;
      padding: 16px; width: calc(100% - 32px); max-width: 330px; color: #F8FAFC;
      text-align: center; box-shadow: 0 20px 40px rgba(0,0,0,0.6);
      max-height: 86vh; overflow-y: auto; margin: auto;
    }
    dialog.app-dialog[open] {
      animation: modalSpringIn 0.28s cubic-bezier(0.32, 0.72, 0, 1) both;
    }
    @keyframes modalSpringIn {
      from { opacity: 0; transform: translateY(14px) scale(0.96); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    dialog.app-dialog::backdrop {
      background: rgba(0, 0, 0, 0.82); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
    }
    .modal-title { font-size: 15px; font-weight: 700; margin: 0 0 4px; color: #FFF; outline: none; }
    dialog.app-dialog .form-input:disabled, dialog.app-dialog .export-textarea:disabled { opacity: 1; -webkit-text-fill-color: #FFF; }
    .modal-desc { font-size: 11px; color: #8E95A5; margin: 0 0 12px; line-height: 1.35; }
    .modal-hint { font-size: 9.5px; color: #10B981; margin: 6px 0 2px; line-height: 1.3; }
    .modal-btns { display: flex; gap: 6px; margin-top: 10px; }
    .btn-modal-cancel {
      flex: 1; background: #2B303E; color: #CBD5E1; border: none; padding: 9px; border-radius: 7px; font-weight: 600; cursor: pointer; font-size: 11.5px;
    }
    .btn-modal-danger {
      flex: 1; background: #EF4444; color: #FFF; border: none; padding: 9px; border-radius: 7px; font-weight: 700; cursor: pointer; font-size: 11.5px;
    }
    .btn-modal-save {
      flex: 1; background: #10B981; color: #FFF; border: none; padding: 9px; border-radius: 7px; font-weight: 700; cursor: pointer; font-size: 11.5px;
    }
    .settings-tabs {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 3px;
      background: #12141A; border: 1px solid #262B38; border-radius: 9px;
      padding: 3px; margin: 0 0 12px;
    }
    .settings-tab {
      background: transparent; border: none; color: #94A3B8; padding: 6px 2px;
      border-radius: 6px; font-size: 10px; font-weight: 700; cursor: pointer; white-space: nowrap;
      overflow: hidden; text-overflow: ellipsis;
    }
    .settings-tab.active { background: #262E3F; color: #38BDF8; box-shadow: 0 1px 4px rgba(0,0,0,0.3); }
    .settings-pane { display: none; text-align: left; }
    .settings-pane.active { display: block; }
    .settings-card {
      background: #141720; border: 1px solid #252B39; border-radius: 10px;
      padding: 10px; margin-bottom: 9px; text-align: left;
    }
    .settings-card:last-child { margin-bottom: 0; }
    .settings-sub-title { font-size: 11px; font-weight: 700; color: #E2E8F0; margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center; }
    .settings-note { font-size: 9.8px; color: #8E95A5; line-height: 1.4; margin-bottom: 8px; }
    .mem-details summary {
      list-style: none; cursor: pointer; display: flex; justify-content: space-between; align-items: center;
      font-size: 11px; font-weight: 700; color: #E2E8F0; outline: none;
    }
    .mem-details summary::-webkit-details-marker { display: none; }
    .mem-chevron { font-size: 10px; color: #94A3B8; transition: transform 0.15s ease; }
    .mem-details[open] .mem-chevron { transform: rotate(90deg); color: #38BDF8; }
    .mem-body { margin-top: 8px; padding-top: 8px; border-top: 1px solid #232836; }
    .mem-list { max-height: 115px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; margin-bottom: 6px; }
    .mem-item {
      background: #101218; border: 1px solid #262B38; border-radius: 6px; padding: 5px 7px;
      display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 10px;
    }
    .mem-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #CBD5E1; flex: 1; }
    .btn-mem-del { background: transparent; border: none; color: #F87171; font-size: 11px; cursor: pointer; padding: 2px 4px; }
    .backup-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 6px; }
    .btn-backup {
      background: #232836; border: 1px solid #333B4F; color: #E2E8F0; padding: 8px 6px;
      border-radius: 7px; font-size: 10.5px; font-weight: 600; cursor: pointer; text-align: center; width: 100%;
    }
    .btn-backup.primary-csv {
      background: rgba(56, 189, 248, 0.12); border-color: rgba(56, 189, 248, 0.35); color: #38BDF8; font-weight: 700; padding: 9px 8px;
    }
    .settings-note.archive-footnote {
      margin: 7px 0 0; padding-top: 6px; border-top: 1px dashed #232836; color: #94A3B8;
    }
    .settings-note.archive-footnote code { color: #38BDF8; }
    .share-link-pill {
      background: #101218; border: 1px solid #262B38; border-radius: 7px; padding: 6px 8px;
      font-size: 10.5px; color: #38BDF8; font-family: monospace; text-align: center; margin-bottom: 8px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .about-badge {
      display: inline-block; background: rgba(245, 158, 11, 0.14); color: #FBBF24;
      font-size: 9.5px; font-weight: 700; padding: 2px 7px; border-radius: 5px; margin-bottom: 6px;
    }
    .pp-err-msg { font-size: 9.8px; color: #F87171; margin: 4px 0 0; display: none; line-height: 1.3; }
    .visually-hidden {
      position: absolute; clip-path: inset(50%); overflow: hidden;
      width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; white-space: nowrap;
    }
    .switch-row {
      position: relative; display: flex; align-items: center; justify-content: space-between; gap: 10px;
      margin-top: 9px; padding-top: 8px; border-top: 1px dashed #252B39; cursor: pointer;
    }
    .switch-meta { min-width: 0; flex: 1; }
    .switch-title { font-size: 10.5px; font-weight: 700; color: #E2E8F0; display: block; }
    .switch-sub { font-size: 9px; color: #8E95A5; display: block; margin-top: 1px; line-height: 1.3; }
    .switch-track {
      position: relative; width: 38px; height: 22px; background: #262C3B; border: 1px solid #353D52;
      border-radius: 99px; flex-shrink: 0; transition: background 0.18s ease, border-color 0.18s ease;
    }
    .switch-thumb {
      position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%;
      background: #CBD5E1; transition: transform 0.18s ease, background 0.18s ease;
    }
    input.visually-hidden:checked + .switch-track { background: rgba(16, 185, 129, 0.28); border-color: #10B981; }
    input.visually-hidden:checked + .switch-track .switch-thumb { transform: translateX(16px); background: #34D399; }
    input.visually-hidden:focus-visible + .switch-track { outline: 2px solid #38BDF8; outline-offset: 2px; }

    /* PromptPay Receive QR Card */
    .pp-qr-card {
      background: #FFFFFF; color: #0F172A; border-radius: 12px; overflow: hidden;
      margin: 4px auto 10px; max-width: 248px; box-shadow: 0 8px 24px rgba(0,0,0,0.35);
    }
    .pp-qr-banner {
      background: linear-gradient(135deg, #003D6B 0%, #0E4D8A 100%);
      color: #FFFFFF; padding: 7px 10px; font-size: 11.5px; font-weight: 800; letter-spacing: 0.3px;
      display: flex; align-items: center; justify-content: center; gap: 5px;
    }
    .pp-qr-svg-wrap { width: 196px; height: 196px; margin: 10px auto 4px; display: flex; align-items: center; justify-content: center; }
    .pp-qr-svg-wrap svg { width: 100%; height: 100%; display: block; }
    .pp-qr-meta { padding: 0 12px 10px; text-align: center; }
    .pp-disp-name { font-size: 12px; font-weight: 800; color: #0F172A; margin-bottom: 2px; word-break: break-word; }
    .pp-disp-id-row { display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; color: #475569; font-weight: 600; }
    .btn-pp-eye { background: transparent; border: none; font-size: 11px; cursor: pointer; padding: 0 2px; line-height: 1; }
    .pp-disp-amt {
      display: none; margin-top: 5px; background: #ECFDF5; color: #047857; border: 1px solid #A7F3D0;
      font-size: 11.5px; font-weight: 800; padding: 3px 9px; border-radius: 99px;
    }
    .pp-amt-row { display: flex; gap: 6px; align-items: center; }
    .btn-pp-clear {
      background: #2B303E; border: 1px solid #3A4154; color: #CBD5E1; border-radius: 7px;
      padding: 8px 10px; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap; display: none;
    }
    .pp-empty-box {
      background: #141720; border: 1px dashed #334155; border-radius: 11px;
      padding: 16px 12px; margin: 6px 0 10px; text-align: center;
    }
    .export-textarea {
      width: 100%; height: 90px; background: #12141A; border: 1px solid #2B303E;
      border-radius: 6px; color: #CBD5E1; font-family: monospace; font-size: 11px;
      padding: 6px; outline: none; margin-bottom: 8px;
    }
    .app-toast {
      position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 16px) + 14px);
      transform: translateX(-50%) translateY(18px);
      background: rgba(15, 23, 42, 0.96); color: #F8FAFC;
      border: 1px solid rgba(56, 189, 248, 0.4); border-radius: 99px;
      padding: 7px 14px; font-size: 11.5px; font-weight: 700;
      box-shadow: 0 8px 24px rgba(0,0,0,0.45);
      opacity: 0; pointer-events: none; z-index: 9999; white-space: nowrap;
      transition: opacity 0.2s ease, transform 0.2s ease;
    }
    .app-toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

    /* Category Expand Toggle, Theme Switcher, Safe Clear & Footer */
    .cat-toggle-btn {
      margin-top: 7px; width: 100%; background: rgba(56, 189, 248, 0.08);
      border: 1px dashed rgba(56, 189, 248, 0.3); color: #38BDF8;
      border-radius: 7px; padding: 5px 8px; font-size: 10px; font-weight: 700; cursor: pointer;
    }
    .theme-toggle-group {
      display: grid; grid-template-columns: 1fr 1fr; gap: 6px;
      background: #101218; border: 1px solid #262B38; border-radius: 9px; padding: 3px;
    }
    .theme-opt-btn {
      background: transparent; border: 1px solid transparent; color: #94A3B8;
      border-radius: 6px; padding: 7px 6px; font-size: 11px; font-weight: 700; cursor: pointer;
    }
    .theme-opt-btn.active {
      background: #262E3F; color: #38BDF8; border-color: rgba(56, 189, 248, 0.35);
    }
    .dashboard-footer {
      text-align: center; font-size: 10.5px; color: #64748B;
      padding: 6px 0 18px; letter-spacing: 0.2px;
    }
    .footer-brand-btn {
      background: transparent; border: none; color: #94A3B8; font-weight: 700;
      font-size: 10.5px; padding: 0; cursor: pointer; text-decoration: underline;
      text-decoration-color: rgba(148, 163, 184, 0.4); text-underline-offset: 2px;
    }

    /* Light Mode Theme Overrides */
    html[data-theme="light"] body { background: #F1F5F9; color: #0F172A; }
    html[data-theme="light"] .header h1 { color: #0F172A; }
    html[data-theme="light"] .ver-pill { color: #0284C7; background: rgba(2, 132, 199, 0.1); border-color: rgba(2, 132, 199, 0.28); }
    html[data-theme="light"] .btn-icon { background: #FFFFFF; border-color: #CBD5E1; color: #1E293B; }
    html[data-theme="light"] .btn-icon.accent { background: rgba(2, 132, 199, 0.1); color: #0284C7; border-color: rgba(2, 132, 199, 0.35); }
    html[data-theme="light"] .month-bar { background: #FFFFFF; border-color: #E2E8F0; }
    html[data-theme="light"] .btn-month-nav { background: #F1F5F9; border-color: #CBD5E1; color: #334155; }
    html[data-theme="light"] .month-label-wrap { color: #0F172A; }
    html[data-theme="light"] .btn-jump-today { background: rgba(2, 132, 199, 0.1); border-color: rgba(2, 132, 199, 0.3); color: #0284C7; }
    html[data-theme="light"] .card { background: #FFFFFF; border-color: #E2E8F0; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04); }
    html[data-theme="light"] .card-title { color: #64748B; }
    html[data-theme="light"] .card-val { color: #DC2626; }
    html[data-theme="light"] .card-val.month { color: #0284C7; }
    html[data-theme="light"] .card-sub { color: #64748B; }
    html[data-theme="light"] .budget-card { background: #FFFFFF; border-color: #E2E8F0; }
    html[data-theme="light"] .budget-lbl { color: #1E293B; }
    html[data-theme="light"] .budget-track { background: #E2E8F0; }
    html[data-theme="light"] .budget-empty-prompt { color: #64748B; }
    html[data-theme="light"] .cat-box { background: #FFFFFF; border-color: #E2E8F0; }
    html[data-theme="light"] .cat-title { color: #64748B; }
    html[data-theme="light"] .cat-chevron { color: #64748B; }
    html[data-theme="light"] .cat-collapsed-preview { border-top-color: #E2E8F0; color: #475569; }
    html[data-theme="light"] .cat-collapsed-preview strong { color: #0284C7; }
    html[data-theme="light"] .cat-name { color: #1E293B; }
    html[data-theme="light"] .cat-bar-wrap { background: #E2E8F0; }
    html[data-theme="light"] .cat-bar-inner { background: #0284C7; }
    html[data-theme="light"] .cat-amt { color: #475569; }
    html[data-theme="light"] .cat-invest-summary { border-top-color: #E2E8F0; color: #059669; }
    html[data-theme="light"] .cat-toggle-btn { background: rgba(2, 132, 199, 0.06); border-color: rgba(2, 132, 199, 0.3); color: #0284C7; }
    html[data-theme="light"] .chart-box { background: #FFFFFF; border-color: #E2E8F0; }
    html[data-theme="light"] .chart-title { color: #1E293B; }
    html[data-theme="light"] .chart-title.invest { color: #059669; }
    html[data-theme="light"] .tab-group { background: #F1F5F9; }
    html[data-theme="light"] .tab-btn { color: #64748B; }
    html[data-theme="light"] .tab-btn.active { background: #0284C7; color: #FFFFFF; }
    html[data-theme="light"] .tab-btn.invest.active { background: #059669; color: #FFFFFF; }
    html[data-theme="light"] .bars-container { border-bottom-color: #E2E8F0; }
    html[data-theme="light"] .bar-val-tip { color: #475569; }
    html[data-theme="light"] .quick-drawer { background: #FFFFFF; border-color: #CBD5E1; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08); }
    html[data-theme="light"] .form-lbl { color: #475569; }
    html[data-theme="light"] .form-input { background: #F8FAFC; border-color: #CBD5E1; color: #0F172A; }
    html[data-theme="light"] .cat-btn { background: #F8FAFC; border-color: #CBD5E1; color: #475569; }
    html[data-theme="light"] .cat-btn.active { border-color: #0284C7; color: #0284C7; background: rgba(2, 132, 199, 0.1); }
    html[data-theme="light"] .search-input { background: #FFFFFF; border-color: #CBD5E1; color: #0F172A; }
    html[data-theme="light"] .btn-scope { background: #FFFFFF; border-color: #CBD5E1; color: #475569; }
    html[data-theme="light"] .btn-scope.all { border-color: #0284C7; color: #0284C7; background: rgba(2, 132, 199, 0.08); }
    html[data-theme="light"] .chip { background: #FFFFFF; border-color: #CBD5E1; color: #475569; }
    html[data-theme="light"] .chip.active { background: #0284C7; color: #FFFFFF; border-color: #0284C7; }
    html[data-theme="light"] .list-title { color: #64748B; }
    html[data-theme="light"] .tx-item { background: #FFFFFF; border-color: #E2E8F0; }
    html[data-theme="light"] .tx-item.is-new { border-color: rgba(2, 132, 199, 0.45); background: linear-gradient(90deg, rgba(2, 132, 199, 0.06), #FFFFFF 55%); }
    html[data-theme="light"] .tx-badge-new { background: rgba(2, 132, 199, 0.12); color: #0284C7; border-color: rgba(2, 132, 199, 0.35); }
    html[data-theme="light"] .tx-badge-rec { background: rgba(124, 58, 237, 0.1); color: #6D28D9; border-color: rgba(124, 58, 237, 0.28); }
    html[data-theme="light"] .cat-pill { background: #F1F5F9; color: #334155; border-color: #CBD5E1; }
    html[data-theme="light"] .tx-name { color: #0F172A; }
    html[data-theme="light"] .tx-note { color: #0284C7; }
    html[data-theme="light"] .tx-amount { color: #DC2626; }
    html[data-theme="light"] .tx-amount.invest { color: #059669; }
    html[data-theme="light"] .btn-load-more { background: #FFFFFF; color: #0284C7; border-color: #CBD5E1; }
    html[data-theme="light"] .btn-load-more:active { background: #E2E8F0; }
    html[data-theme="light"] dialog.app-dialog { background: #FFFFFF; border-color: #CBD5E1; color: #0F172A; box-shadow: 0 20px 40px rgba(15, 23, 42, 0.18); }
    html[data-theme="light"] dialog.app-dialog::backdrop { background: rgba(15, 23, 42, 0.45); }
    html[data-theme="light"] .modal-title { color: #0F172A; }
    html[data-theme="light"] dialog.app-dialog .form-input:disabled,
    html[data-theme="light"] dialog.app-dialog .export-textarea:disabled { -webkit-text-fill-color: #0F172A; }
    html[data-theme="light"] .modal-desc { color: #64748B; }
    html[data-theme="light"] .btn-modal-cancel { background: #E2E8F0; color: #334155; }
    html[data-theme="light"] .settings-tabs { background: #F1F5F9; border-color: #E2E8F0; }
    html[data-theme="light"] .settings-tab { color: #64748B; }
    html[data-theme="light"] .settings-tab.active { background: #FFFFFF; color: #0284C7; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08); }
    html[data-theme="light"] .settings-card { background: #F8FAFC; border-color: #E2E8F0; }
    html[data-theme="light"] .settings-sub-title { color: #0F172A; }
    html[data-theme="light"] .settings-note { color: #64748B; }
    html[data-theme="light"] .settings-note strong { color: #0F172A !important; }
    html[data-theme="light"] .mem-details summary { color: #0F172A; }
    html[data-theme="light"] .mem-body { border-top-color: #E2E8F0; }
    html[data-theme="light"] .mem-item { background: #FFFFFF; border-color: #E2E8F0; }
    html[data-theme="light"] .mem-text { color: #334155; }
    html[data-theme="light"] .btn-backup { background: #FFFFFF; border-color: #CBD5E1; color: #1E293B; }
    html[data-theme="light"] .btn-backup.primary-csv { background: rgba(2, 132, 199, 0.08); border-color: rgba(2, 132, 199, 0.35); color: #0284C7; }
    html[data-theme="light"] .settings-note.archive-footnote { border-top-color: #E2E8F0; color: #64748B; }
    html[data-theme="light"] .settings-note.archive-footnote code { color: #0284C7; }
    html[data-theme="light"] .share-link-pill { background: #FFFFFF; border-color: #CBD5E1; color: #0284C7; }
    html[data-theme="light"] .switch-row { border-top-color: #E2E8F0; }
    html[data-theme="light"] .switch-title { color: #0F172A; }
    html[data-theme="light"] .switch-sub { color: #64748B; }
    html[data-theme="light"] .switch-track { background: #CBD5E1; border-color: #94A3B8; }
    html[data-theme="light"] .switch-thumb { background: #FFFFFF; }
    html[data-theme="light"] .btn-pp-clear { background: #E2E8F0; border-color: #CBD5E1; color: #334155; }
    html[data-theme="light"] .pp-empty-box { background: #F8FAFC; border-color: #CBD5E1; }
    html[data-theme="light"] .export-textarea { background: #F8FAFC; border-color: #CBD5E1; color: #0F172A; }
    html[data-theme="light"] .theme-toggle-group { background: #E2E8F0; border-color: #CBD5E1; }
    html[data-theme="light"] .theme-opt-btn { color: #475569; }
    html[data-theme="light"] .theme-opt-btn.active { background: #FFFFFF; color: #0284C7; border-color: rgba(2, 132, 199, 0.3); box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08); }
    html[data-theme="light"] .footer-brand-btn { color: #475569; }
    html[data-theme="light"] .app-toast { background: rgba(255, 255, 255, 0.96); color: #0F172A; border-color: rgba(2, 132, 199, 0.45); box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14); }

    /* Retention 18-Month Warning Banner */
    .retention-banner {
      display: none;
      margin-bottom: 12px;
      padding: 12px 13px;
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(245, 158, 11, 0.14), rgba(245, 158, 11, 0.05));
      border: 1px solid rgba(245, 158, 11, 0.4);
    }
    .retention-banner.show { display: block; }
    .retention-msg { font-size: 11.5px; line-height: 1.5; color: #FDE68A; margin-bottom: 9px; font-weight: 500; }
    .retention-actions { display: flex; flex-wrap: wrap; gap: 6px; }
    .btn-ret {
      border: none; border-radius: 9px; padding: 7px 10px; font-size: 11px; font-weight: 700;
      cursor: pointer; font-family: inherit; transition: transform 0.12s ease, opacity 0.15s ease;
    }
    .btn-ret:active { transform: scale(0.96); }
    .btn-ret-backup { background: #38BDF8; color: #0B0D14; }
    .btn-ret-del { background: #EF4444; color: #FFFFFF; }
    .btn-ret-del:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn-ret-snooze { background: rgba(255, 255, 255, 0.08); color: #CBD5E1; border: 1px solid rgba(255, 255, 255, 0.14); }
    html[data-theme="light"] .retention-banner { background: linear-gradient(135deg, rgba(245, 158, 11, 0.12), #FFFBEB); border-color: rgba(217, 119, 6, 0.4); }
    html[data-theme="light"] .retention-msg { color: #92400E; }
    html[data-theme="light"] .btn-ret-snooze { background: #FFFFFF; color: #475569; border-color: #CBD5E1; }

    /* Center Announcement Modal */
    .ann-backdrop {
      position: fixed; inset: 0; z-index: 9999;
      background: rgba(5, 7, 12, 0.72);
      backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
      display: none; align-items: center; justify-content: center; padding: 20px;
    }
    .ann-backdrop.show { display: flex; }
    .ann-card {
      width: 100%; max-width: 340px; border-radius: 20px; overflow: hidden;
      background: #171A24; border: 1px solid rgba(56, 189, 248, 0.35);
      box-shadow: 0 24px 48px rgba(0, 0, 0, 0.55);
      animation: annPop 0.28s cubic-bezier(0.32, 0.72, 0, 1) both;
    }
    @keyframes annPop {
      from { opacity: 0; transform: scale(0.92) translateY(10px); }
      to { opacity: 1; transform: scale(1) translateY(0); }
    }
    .ann-img { width: 100%; max-height: 170px; object-fit: cover; display: block; background: #0B0D14; }
    .ann-body { padding: 16px 18px 18px; }
    .ann-date { font-size: 10px; font-weight: 700; color: #38BDF8; letter-spacing: 0.4px; margin-bottom: 5px; }
    .ann-title { font-size: 15.5px; font-weight: 800; color: #F8FAFC; line-height: 1.35; margin-bottom: 8px; }
    .ann-msg { font-size: 12.5px; color: #CBD5E1; line-height: 1.55; margin-bottom: 16px; white-space: pre-line; }
    .ann-btn {
      width: 100%; border: none; border-radius: 12px; padding: 11px 14px;
      background: linear-gradient(135deg, #38BDF8, #0284C7); color: #FFFFFF;
      font-size: 13px; font-weight: 800; cursor: pointer; font-family: inherit;
    }
    .ann-btn:active { transform: scale(0.97); }
    .ann-btn-sub {
      width: 100%; border: none; background: transparent; color: #94A3B8;
      font-size: 11.5px; font-weight: 600; padding: 9px 8px 2px;
      cursor: pointer; font-family: inherit;
    }
    .ann-btn-sub:active { opacity: 0.7; }
    html[data-theme="light"] .ann-card { background: #FFFFFF; border-color: rgba(2, 132, 199, 0.3); box-shadow: 0 20px 44px rgba(15, 23, 42, 0.2); }
    html[data-theme="light"] .ann-title { color: #0F172A; }
    html[data-theme="light"] .ann-msg { color: #475569; }
    html[data-theme="light"] .ann-btn-sub { color: #64748B; }

    /* #Hashtag Bar, Summary & Clickable Tag Pills */
    .hashtag-bar { display: none; gap: 6px; overflow-x: auto; padding: 2px 0 8px; scrollbar-width: none; }
    .hashtag-bar.show { display: flex; }
    .hashtag-bar::-webkit-scrollbar { display: none; }
    .hashtag-chip {
      flex-shrink: 0; border-radius: 99px; padding: 4px 10px; font-size: 10.5px; font-weight: 700;
      border: 1px solid rgba(167, 139, 250, 0.35); background: rgba(167, 139, 250, 0.1);
      color: #C4B5FD; cursor: pointer; font-family: inherit; white-space: nowrap;
    }
    .hashtag-chip.active { background: #8B5CF6; color: #FFFFFF; border-color: #8B5CF6; }
    .hashtag-summary {
      display: none; align-items: center; justify-content: space-between; gap: 8px;
      margin-bottom: 10px; padding: 9px 12px; border-radius: 12px;
      background: rgba(139, 92, 246, 0.12); border: 1px solid rgba(139, 92, 246, 0.35);
      font-size: 11px; color: #DDD6FE;
    }
    .hashtag-summary.show { display: flex; }
    .btn-tag-scope {
      border: 1px solid rgba(196, 181, 253, 0.35); background: rgba(139, 92, 246, 0.2);
      color: #EDE9FE; border-radius: 8px; padding: 4px 8px; font-size: 10px; font-weight: 700; cursor: pointer;
    }
    .tx-tag-pill {
      display: inline-block; border: none; border-radius: 6px; padding: 1px 6px; margin-left: 3px;
      background: rgba(139, 92, 246, 0.18); color: #C4B5FD; font-size: 10px; font-weight: 700;
      cursor: pointer; font-family: inherit;
    }
    .cat-row.clickable { cursor: pointer; border-radius: 8px; padding: 3px 4px; margin: 0 -4px; }
    .cat-row.clickable:active { background: rgba(56, 189, 248, 0.08); }
    .cat-row.is-active-bank { background: rgba(56, 189, 248, 0.14); outline: 1px solid rgba(56, 189, 248, 0.35); }

    /* Split Bill Panel inside Edit Modal */
    .split-toggle-row { display: flex; gap: 6px; align-items: center; }
    .btn-split-toggle {
      flex-shrink: 0; border-radius: 10px; padding: 9px 11px; font-size: 11px; font-weight: 700;
      border: 1px solid rgba(56, 189, 248, 0.4); background: rgba(56, 189, 248, 0.12);
      color: #38BDF8; cursor: pointer; font-family: inherit; white-space: nowrap;
    }
    .split-box {
      display: none; margin: -2px 0 12px; padding: 10px 11px; border-radius: 12px;
      background: rgba(56, 189, 248, 0.07); border: 1px solid rgba(56, 189, 248, 0.28);
    }
    .split-box.show { display: block; }
    .split-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .split-stepper { display: inline-flex; align-items: center; gap: 8px; background: #12151E; border: 1px solid #2A3142; border-radius: 9px; padding: 3px 6px; }
    .split-step-btn { border: none; background: #1F2534; color: #F8FAFC; width: 22px; height: 22px; border-radius: 6px; font-weight: 800; cursor: pointer; }
    .split-per { font-size: 13px; font-weight: 800; color: #38BDF8; }
    .split-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .btn-split-act { border: none; border-radius: 9px; padding: 7px 8px; font-size: 10.5px; font-weight: 700; cursor: pointer; font-family: inherit; }
    .btn-split-qr { background: #0284C7; color: #FFFFFF; }
    .btn-split-apply { background: #1E2534; color: #E2E8F0; border: 1px solid #334155; }
    html[data-theme="light"] .hashtag-chip { background: rgba(139, 92, 246, 0.08); color: #6D28D9; border-color: rgba(139, 92, 246, 0.3); }
    html[data-theme="light"] .hashtag-chip.active { background: #7C3AED; color: #FFFFFF; }
    html[data-theme="light"] .hashtag-summary { background: rgba(139, 92, 246, 0.08); color: #4C1D95; }
    html[data-theme="light"] .btn-tag-scope { background: rgba(139, 92, 246, 0.14); color: #5B21B6; }
    html[data-theme="light"] .tx-tag-pill { background: rgba(139, 92, 246, 0.12); color: #6D28D9; }
    html[data-theme="light"] .split-stepper { background: #FFFFFF; border-color: #CBD5E1; }
    html[data-theme="light"] .split-step-btn { background: #E2E8F0; color: #0F172A; }
    html[data-theme="light"] .btn-split-apply { background: #FFFFFF; color: #334155; border-color: #CBD5E1; }

    /* Compact 1-Screen Edit & Quick-Add Modals */
    #edit-item-modal, #quick-add-modal { padding: 14px 14px 12px; }
    #edit-item-modal .form-group, #quick-add-modal .form-group { margin-bottom: 7px; }
    #edit-item-modal .form-lbl, #quick-add-modal .form-lbl { font-size: 10px; margin-bottom: 3px; }
    #edit-item-modal .form-input, #quick-add-modal .form-input { padding: 7px 9px; font-size: 12.5px; }
    #edit-item-modal .select-grid, #quick-add-modal .select-grid { grid-template-columns: repeat(4, 1fr); gap: 4px; }
    #quick-add-modal #drawer-ch-grid { grid-template-columns: repeat(3, 1fr); }
    #edit-item-modal .cat-btn, #quick-add-modal .cat-btn { padding: 5px 2px; font-size: 9.5px; border-radius: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #edit-item-modal .modal-hint, #quick-add-modal .modal-hint { margin: 4px 0 0; font-size: 9.5px; }
    #edit-item-modal .modal-btns, #quick-add-modal .modal-btns { margin-top: 9px; }
    .edit-head-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .edit-head-row .modal-title { margin: 0; font-size: 14.5px; text-align: left; }
    .btn-flag-mini {
      border: 1px solid rgba(248, 113, 113, 0.35); background: rgba(248, 113, 113, 0.1);
      color: #FCA5A5; border-radius: 8px; padding: 4px 8px; font-size: 10px; font-weight: 700;
      cursor: pointer; font-family: inherit; white-space: nowrap; flex-shrink: 0;
    }
    .tag-suggest-row { display: none; gap: 4px; overflow-x: auto; padding: 4px 0 0; scrollbar-width: none; }
    .tag-suggest-row.show { display: flex; }
    .tag-suggest-row::-webkit-scrollbar { display: none; }
    .tag-suggest-btn {
      flex-shrink: 0; border-radius: 99px; padding: 2px 7px; font-size: 9.5px; font-weight: 700;
      border: 1px solid rgba(167, 139, 250, 0.35); background: rgba(167, 139, 250, 0.1);
      color: #C4B5FD; cursor: pointer; font-family: inherit; white-space: nowrap;
    }
    .tag-suggest-btn.active { background: #8B5CF6; color: #FFFFFF; border-color: #8B5CF6; }
    html[data-theme="light"] .tag-suggest-btn { background: rgba(139, 92, 246, 0.08); color: #6D28D9; border-color: rgba(139, 92, 246, 0.3); }
    html[data-theme="light"] .tag-suggest-btn.active { background: #7C3AED; color: #FFFFFF; }
    html[data-theme="light"] .btn-flag-mini { color: #DC2626; background: rgba(239, 68, 68, 0.08); border-color: rgba(239, 68, 68, 0.3); }

    /* v6.14.0 Salaried Features: Privacy Blur, Smart Coach, Insights Heatmap, Quick Chips */
    body.privacy-blur .privacy-num { filter: blur(6px); transition: filter 0.18s ease; user-select: none; }
    .coach-strip { margin-top: 7px; padding-top: 6px; border-top: 1px dashed var(--border-subtle); display: flex; flex-direction: column; gap: 2px; }
    .coach-head { font-size: 10.5px; font-weight: 700; line-height: 1.35; color: var(--text-primary); }
    .coach-sub { font-size: 10px; line-height: 1.35; color: var(--text-muted); }
    .hm-weekdays { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; margin-bottom: 4px; text-align: center; font-size: 9px; font-weight: 700; color: var(--text-muted); }
    .hm-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; }
    .hm-cell { border-radius: 7px; padding: 5px 2px; text-align: center; font-size: 10px; font-weight: 700; cursor: pointer; border: 1px solid transparent; transition: transform 0.12s; }
    .hm-cell:active { transform: scale(0.94); }
    .hm-cell.lv-future { opacity: 0.35; background: rgba(148,163,184,0.08); color: var(--text-muted); }
    .hm-cell.lv-0 { background: rgba(16,185,129,0.16); color: #34D399; border-color: rgba(16,185,129,0.28); }
    .hm-cell.lv-1 { background: rgba(56,189,248,0.14); color: #38BDF8; }
    .hm-cell.lv-2 { background: rgba(56,189,248,0.32); color: #E0F2FE; }
    .hm-cell.lv-3 { background: rgba(245,158,11,0.28); color: #FBBF24; }
    .hm-cell.lv-4 { background: rgba(239,68,68,0.34); color: #FCA5A5; border-color: rgba(239,68,68,0.45); }
    .hm-cell.active-day { outline: 2px solid #38BDF8; outline-offset: -1px; }
    html[data-theme="light"] .hm-cell.lv-0 { color: #059669; }
    html[data-theme="light"] .hm-cell.lv-1 { color: #0284C7; }
    html[data-theme="light"] .hm-cell.lv-2 { background: rgba(2,132,199,0.22); color: #0369A1; }
    html[data-theme="light"] .hm-cell.lv-3 { color: #B45309; }
    html[data-theme="light"] .hm-cell.lv-4 { color: #DC2626; }
    .wk-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
    .wk-card { background: rgba(148,163,184,0.07); border: 1px solid var(--border-subtle); border-radius: 10px; padding: 8px 10px; }
    .wk-lbl { font-size: 9.5px; color: var(--text-muted); font-weight: 600; }
    .wk-val { font-size: 13px; font-weight: 800; color: var(--text-primary); margin-top: 2px; }
    .qfilter-row { display: flex; gap: 6px; overflow-x: auto; padding: 2px 0 6px; scrollbar-width: none; }
    .qfilter-row::-webkit-scrollbar { display: none; }
    .qchip { flex-shrink: 0; font-size: 10.5px; font-weight: 700; padding: 4px 10px; border-radius: 99px; border: 1px solid var(--border-subtle); background: rgba(148,163,184,0.08); color: var(--text-muted); cursor: pointer; }
    .qchip.active { background: rgba(56,189,248,0.18); border-color: #38BDF8; color: #38BDF8; }

    /* Challenge Badges & Rank System */
    .badge-rank-card {
      padding: 10px 12px; border-radius: 12px; margin-bottom: 10px;
      background: linear-gradient(135deg, rgba(56,189,248,0.14), rgba(168,85,247,0.14));
      border: 1px solid rgba(56,189,248,0.3);
    }
    .badge-rank-card.is-supporter {
      background: linear-gradient(135deg, rgba(245,158,11,0.22), rgba(234,179,8,0.12), rgba(251,191,36,0.18));
      border: 1.5px solid #F59E0B;
      box-shadow: 0 0 16px rgba(245,158,11,0.22);
    }
    .badge-rank-card.is-supporter .badge-rank-fill {
      background: linear-gradient(90deg, #D97706, #FDE047, #F59E0B);
    }
    .badge-rank-left { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; min-width: 0; }
    .badge-rank-supporter-pill {
      display: none; font-size: 9px; font-weight: 900; letter-spacing: 0.4px;
      padding: 2px 7px; border-radius: 99px; color: #451A03;
      background: linear-gradient(135deg, #FDE047, #F59E0B);
      box-shadow: 0 1px 4px rgba(245,158,11,0.35);
    }
    .badge-rank-card.is-supporter .badge-rank-supporter-pill { display: inline-flex; align-items: center; gap: 3px; }
    body.is-supporter::before {
      content: "";
      position: fixed; top: 0; left: 0; right: 0; height: 2.5px; z-index: 9999; pointer-events: none;
      background: linear-gradient(90deg, #B45309, #FDE047, #F59E0B, #FEF08A, #D97706);
    }
    .badge-strip {
      width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 7px 11px; margin-bottom: 10px; border-radius: 11px;
      border: 1px solid var(--border-subtle); background: var(--surface-card);
      color: var(--text-primary); font-family: inherit; cursor: pointer; position: relative; overflow: hidden;
      transition: transform 0.14s ease, border-color 0.2s ease;
    }
    .badge-strip:active { transform: scale(0.985); }
    .badge-strip-left { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 11px; font-weight: 700; }
    .badge-strip-rank { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-secondary); font-weight: 600; font-size: 10.5px; }
    .badge-strip-right { flex-shrink: 0; font-size: 10px; font-weight: 700; color: var(--text-muted); display: flex; align-items: center; gap: 5px; }
    .badge-strip.is-supporter {
      border: 1.5px solid transparent;
      background:
        linear-gradient(var(--surface-card), var(--surface-card)) padding-box,
        linear-gradient(120deg, #B45309, #FDE047, #F59E0B, #FEF08A, #B45309) border-box;
      box-shadow: 0 4px 16px rgba(245,158,11,0.18), inset 0 1px 0 rgba(254,240,138,0.22);
    }
    .badge-strip.is-supporter::after {
      content: "";
      position: absolute; top: 0; bottom: 0; left: -60%; width: 45%; pointer-events: none;
      background: linear-gradient(105deg, transparent, rgba(254,240,138,0.22), transparent);
      animation: supporterShimmer 4.2s ease-in-out infinite;
    }
    @keyframes supporterShimmer {
      0%, 55% { left: -60%; }
      100% { left: 130%; }
    }
    .supporter-vip-pill {
      display: none; font-size: 8.5px; font-weight: 900; letter-spacing: 0.4px;
      padding: 2px 6px; border-radius: 99px; color: #451A03;
      background: linear-gradient(135deg, #FDE047, #F59E0B);
      box-shadow: 0 1px 4px rgba(245,158,11,0.35);
    }
    .badge-strip.is-supporter .supporter-vip-pill { display: inline-flex; align-items: center; gap: 2px; }
    .badge-strip.is-supporter .badge-strip-right { color: #D97706; }
    html[data-theme="dark"] .badge-strip.is-supporter .badge-strip-right { color: #FBBF24; }
    .badge-tip-prompt {
      display: none; padding: 9px 11px; border-radius: 11px; margin-bottom: 10px;
      background: rgba(245,158,11,0.1); border: 1px solid rgba(245,158,11,0.35);
      font-size: 10.5px; line-height: 1.4; color: var(--text-primary);
    }
    .badge-tip-prompt.show { display: block; }
    .badge-tip-actions { display: flex; gap: 6px; margin-top: 7px; }
    .badge-rank-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .badge-rank-name { font-size: 13px; font-weight: 800; color: var(--text-primary); }
    .badge-rank-score { font-size: 11px; font-weight: 700; color: #38BDF8; }
    .badge-rank-bar { height: 6px; border-radius: 99px; background: rgba(148,163,184,0.2); overflow: hidden; }
    .badge-rank-fill { height: 100%; border-radius: 99px; background: linear-gradient(90deg, #38BDF8, #A855F7); transition: width 0.3s ease; }
    .badge-filter-row { display: flex; gap: 6px; margin-bottom: 10px; }
    .badge-filter-btn {
      flex: 1; padding: 5px 6px; border-radius: 8px; font-size: 10.5px; font-weight: 700;
      border: 1px solid var(--border-subtle); background: rgba(148,163,184,0.08); color: var(--text-muted); cursor: pointer;
    }
    .badge-filter-btn.active { background: rgba(56,189,248,0.18); border-color: #38BDF8; color: #38BDF8; }
    .badge-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; max-height: 52vh; overflow-y: auto; padding-right: 2px; }
    .badge-card {
      padding: 9px; border-radius: 11px; border: 1px solid var(--border-subtle);
      background: var(--surface-card); display: flex; flex-direction: column; justify-content: space-between; gap: 5px;
    }
    .badge-card.unlocked {
      border-color: rgba(52,211,153,0.45);
      background: linear-gradient(180deg, rgba(16,185,129,0.12), var(--surface-card));
    }
    .badge-card.locked { opacity: 0.78; }
    .badge-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 4px; }
    .badge-ico { font-size: 20px; line-height: 1; }
    .badge-status-pill {
      font-size: 8.5px; font-weight: 800; padding: 2px 5px; border-radius: 99px;
      background: rgba(148,163,184,0.16); color: var(--text-muted);
    }
    .badge-card.unlocked .badge-status-pill { background: rgba(16,185,129,0.2); color: #34D399; }
    .badge-title { font-size: 11px; font-weight: 800; color: var(--text-primary); line-height: 1.25; }
    .badge-desc { font-size: 9.5px; color: var(--text-muted); line-height: 1.3; }
    .badge-prog-bar { height: 4px; border-radius: 99px; background: rgba(148,163,184,0.18); overflow: hidden; margin-top: 2px; }
    .badge-prog-fill { height: 100%; border-radius: 99px; background: #38BDF8; }
    .badge-card.unlocked .badge-prog-fill { background: #34D399; }
    .badge-try-btn {
      margin-top: 2px; width: 100%; padding: 4px 6px; border-radius: 7px; font-size: 9.5px; font-weight: 700;
      border: 1px solid rgba(56,189,248,0.35); background: rgba(56,189,248,0.12); color: #38BDF8; cursor: pointer;
    }

    /* v6.14.0 Badge Unlock Celebration & Dashboard Micro-Animations */
    @keyframes dashCardRise {
      from { opacity: 0; transform: translateY(10px) scale(0.985); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .badge-strip { animation: dashCardRise 0.36s cubic-bezier(0.22, 1, 0.36, 1) both; }
    .summary-grid .card:nth-child(1) { animation: dashCardRise 0.38s 0.04s cubic-bezier(0.22, 1, 0.36, 1) both; }
    .summary-grid .card:nth-child(2) { animation: dashCardRise 0.38s 0.08s cubic-bezier(0.22, 1, 0.36, 1) both; }
    .budget-card { animation: dashCardRise 0.4s 0.12s cubic-bezier(0.22, 1, 0.36, 1) both; }
    .cat-box { animation: dashCardRise 0.42s 0.15s cubic-bezier(0.22, 1, 0.36, 1) both; }

    @keyframes badgeCardPop {
      from { opacity: 0; transform: scale(0.88) translateY(8px); }
      to { opacity: 1; transform: scale(1) translateY(0); }
    }
    .badge-card.pop-in { animation: badgeCardPop 0.32s cubic-bezier(0.34, 1.56, 0.64, 1) both; }

    .badge-unlock-banner {
      position: fixed; top: 14px; left: 50%; z-index: 10050;
      transform: translate(-50%, -130%) scale(0.86); opacity: 0; pointer-events: none;
      width: calc(100% - 28px); max-width: 360px; padding: 11px 14px; border-radius: 16px;
      border: 1.5px solid #F59E0B; color: #F8FAFC; font-family: inherit; text-align: left; cursor: pointer;
      background: linear-gradient(135deg, #1E293B 0%, #0F172A 100%);
      box-shadow: 0 12px 32px rgba(0,0,0,0.45), 0 0 20px rgba(245,158,11,0.32);
      display: flex; align-items: center; gap: 11px; overflow: hidden;
      transition: transform 0.48s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.25s ease;
    }
    .badge-unlock-banner.show {
      transform: translate(-50%, 0) scale(1); opacity: 1; pointer-events: auto;
    }
    @keyframes unlockIcoBounce {
      0% { transform: scale(0.4) rotate(-18deg); }
      60% { transform: scale(1.22) rotate(6deg); }
      100% { transform: scale(1) rotate(0deg); }
    }
    .badge-unlock-banner.show .unlock-ico { animation: unlockIcoBounce 0.58s cubic-bezier(0.34, 1.56, 0.64, 1) both; }
    .unlock-ico {
      width: 40px; height: 40px; border-radius: 12px; flex-shrink: 0;
      display: flex; align-items: center; justify-content: center; font-size: 22px;
      background: linear-gradient(135deg, rgba(245,158,11,0.28), rgba(56,189,248,0.22));
      border: 1px solid rgba(253,224,71,0.45);
    }
    .unlock-meta { min-width: 0; flex: 1; }
    .unlock-kicker { font-size: 9.5px; font-weight: 800; color: #FBBF24; letter-spacing: 0.3px; }
    .unlock-title { font-size: 13px; font-weight: 800; color: #FFFFFF; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
    .unlock-sub { font-size: 10px; color: #CBD5E1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
    @keyframes unlockSparkle {
      0% { opacity: 0; transform: translateY(6px) scale(0.5); }
      40% { opacity: 1; transform: translateY(-4px) scale(1.1); }
      100% { opacity: 0; transform: translateY(-14px) scale(0.7); }
    }
    .unlock-spark { position: absolute; right: 12px; top: 8px; font-size: 13px; pointer-events: none; animation: unlockSparkle 1.4s ease-out infinite; }
  </style>
</head>
<body data-live-bridge="${useLiveBridge ? '1' : '0'}">
  <div id="app-toast" class="app-toast" role="status" aria-live="polite"></div>
  <button type="button" id="badge-unlock-banner" class="badge-unlock-banner" onclick="onUnlockBannerTap()" aria-live="polite"></button>
  <div class="header" style="align-items:center;">
    <h1 style="display:flex; align-items:center; gap:6px; min-width:0;">
      <span style="font-size:15px; line-height:1.15; white-space:nowrap;">💸 รายจ่ายของฉัน</span>
      <span class="ver-pill" style="font-size:8.5px; padding:1px 6px; margin:0; flex-shrink:0;">v6.14.0</span>
    </h1>
    <div class="header-actions" style="gap:4px; flex-shrink:0;">
      <button type="button" class="btn-icon" id="btn-privacy-toggle" aria-label="ซ่อน/แสดงตัวเลข" onclick="togglePrivacyBlur()" style="padding:4px 6px; font-size:11px; min-width:26px; justify-content:center;">👁️</button>
      <button type="button" class="btn-icon" aria-label="ตั้งค่า" onclick="openSettingsModal()" style="padding:4px 6px; font-size:11px; min-width:26px; justify-content:center;">⚙️</button>
      <button type="button" class="btn-icon accent" aria-label="QR รับเงิน" onclick="openPromptPayModal()" style="padding:4px 7px; font-size:10.5px;">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="4.5" height="4.5" rx="0.8"/><rect x="9.5" y="2" width="4.5" height="4.5" rx="0.8"/><rect x="2" y="9.5" width="4.5" height="4.5" rx="0.8"/><path d="M9.5 9.5h2v2h-2zM12 12h2v2h-2zM12.5 9.5H14v1M9.5 13v1h1.5"/></svg>
        <span>QR</span>
      </button>
    </div>
  </div>

  <!-- Achievement & Supporter VIP Strip -->
  <button type="button" class="badge-strip" id="badge-status-strip" onclick="openBadgesModal()" aria-label="เปิดหน้าต่าง Challenge Badges">
    <div class="badge-strip-left">
      <span id="badge-strip-trophy">🏆 <span id="badge-count-pill">0/36</span></span>
      <span class="badge-strip-rank" id="badge-strip-rank">• 🌱 มือใหม่หัดจด</span>
    </div>
    <div class="badge-strip-right">
      <span class="supporter-vip-pill">👑 SUPPORTER</span>
      <span>ภารกิจ ›</span>
    </div>
  </button>

  <!-- Month Switcher -->
  <div class="month-bar">
    <button type="button" class="btn-month-nav" id="btn-prev-month" aria-label="เดือนก่อนหน้า" onclick="shiftMonth(-1)">‹</button>
    <div class="month-label-wrap">
      <span id="selected-month-label">📅 เดือนนี้</span>
      <button type="button" class="btn-jump-today" id="btn-jump-current" style="display:none;" onclick="resetToCurrentMonth()">กลับเดือนปัจจุบัน</button>
    </div>
    <button type="button" class="btn-month-nav" id="btn-next-month" aria-label="เดือนถัดไป" onclick="shiftMonth(1)">›</button>
  </div>

  <!-- Safe 18-Month Retention Banner -->
  <div id="retention-banner" class="retention-banner" role="region" aria-label="แจ้งเตือนสำรองข้อมูลเก่า">
    <div class="retention-msg" id="retention-msg"></div>
    <div class="retention-actions">
      <button type="button" class="btn-ret btn-ret-backup" onclick="triggerRetentionBackup()">📥 สำรองข้อมูล (JSON)</button>
      <button type="button" class="btn-ret btn-ret-del" id="btn-retention-delete" disabled onclick="confirmRetentionDelete()">🗑️ ลบข้อมูลเก่ากว่า 18 เดือน</button>
      <button type="button" class="btn-ret btn-ret-snooze" onclick="snoozeRetentionBanner()">⏰ เตือนใหม่ 30 วัน</button>
    </div>
  </div>

  <div class="summary-grid">
    <div class="card">
      <div class="card-title" id="left-card-title">ใช้วันนี้</div>
      <div class="card-val privacy-num" id="sum-today">฿0.00</div>
      <div class="card-sub" id="left-card-sub"></div>
    </div>
    <div class="card" onclick="openSettingsModal()" style="cursor:pointer;">
      <div class="card-title" id="right-card-title">ใช้เดือนนี้</div>
      <div class="card-val month privacy-num" id="sum-month">฿0.00</div>
      <div class="card-sub" id="right-card-sub"></div>
    </div>
  </div>

  <!-- Monthly Budget Bar -->
  <div class="budget-card" id="budget-card" onclick="openSettingsModal()"></div>

  <div class="actions-grid">
    <button type="button" class="btn-action picker" onclick="callAppAction('scan_picker')"><span aria-hidden="true">🖼️</span><span>เลือกสลิป</span></button>
    <button type="button" class="btn-action manual" id="btn-quick-drawer" onclick="toggleQuickDrawer()"><span aria-hidden="true">✏️</span><span>จดสด</span></button>
  </div>

  <div class="chart-box" id="chart-box">
    <div class="chart-header">
      <button type="button" class="cat-title-btn" id="btn-chart-collapse" aria-expanded="true" aria-controls="chart-collapse-wrap" onclick="toggleChartCollapse()">
        <span class="chart-title" id="chart-title">สถิติใช้จ่าย 7 วัน</span>
        <span class="cat-chevron" aria-hidden="true">▾</span>
      </button>
      <div class="chart-controls">
        <div class="tab-group">
          <button type="button" class="tab-btn active" id="tab-type-exp" onclick="switchChartType('expense')">ใช้จ่าย</button>
          <button type="button" class="tab-btn invest" id="tab-type-inv" onclick="switchChartType('invest')">ลงทุน</button>
        </div>
        <div class="tab-group">
          <button type="button" class="tab-btn active" id="tab-7d" onclick="switchChartMode('7d')">7 วัน</button>
          <button type="button" class="tab-btn" id="tab-6m" onclick="switchChartMode('6m')">6 เดือน</button>
        </div>
      </div>
    </div>
    <div class="cat-collapse-wrap" id="chart-collapse-wrap">
      <div class="cat-collapse-inner">
        <div class="bars-container" id="chart-bars"></div>
      </div>
    </div>
  </div>

  <div class="cat-box" id="cat-box">
    <div class="cat-header">
      <button type="button" class="cat-title-btn" id="btn-cat-collapse" aria-expanded="true" aria-controls="cat-collapse-wrap" onclick="toggleBreakdownCollapse()">
        <span class="cat-title" id="cat-box-title">สัดส่วนหมวดหมู่เดือนนี้</span>
        <span class="cat-chevron" aria-hidden="true">▾</span>
      </button>
      <div class="tab-group" role="tablist" aria-label="มุมมองสรุปยอด">
        <button type="button" class="tab-btn active" id="tab-bd-cat" onclick="switchBreakdownTab('category')">หมวดหมู่</button>
        <button type="button" class="tab-btn" id="tab-bd-bank" onclick="switchBreakdownTab('bank')">บัตร/ธนาคาร</button>
        <button type="button" class="tab-btn" id="tab-bd-merchant" onclick="switchBreakdownTab('merchant')">ร้านค้า</button>
      </div>
    </div>
    <div class="cat-collapsed-preview" id="cat-collapsed-preview"></div>
    <div class="cat-collapse-wrap" id="cat-collapse-wrap">
      <div class="cat-collapse-inner">
        <div class="cat-list privacy-num" id="cat-breakdown-list"></div>
      </div>
    </div>
  </div>

  <!-- Collapsible Insights & Heatmap Card -->
  <details class="cat-box" id="insights-details" ontoggle="onInsightsToggle(this.open)" style="margin-bottom:8px;">
    <summary style="list-style:none; cursor:pointer; display:flex; align-items:center; justify-content:space-between; gap:8px; user-select:none;">
      <span class="cat-title">📊 Insights &amp; ปฏิทินรอบเดือน</span>
      <span id="insights-collapsed-summary" style="font-size:10px; color:var(--text-muted); font-weight:600; white-space:nowrap;">แตะเพื่อดู ▾</span>
    </summary>
    <div id="insights-body" style="margin-top:10px; padding-top:8px; border-top:1px dashed var(--border-subtle);"></div>
  </details>

  <!-- Collapsible Tag Summary Card -->
  <details class="cat-box" id="tag-summary-details" style="margin-bottom:8px; display:none;" ontoggle="onTagSummaryToggle(this.open)">
    <summary style="list-style:none; cursor:pointer; display:flex; align-items:center; justify-content:space-between; gap:8px; user-select:none;">
      <span class="cat-title" id="tag-summary-card-title">🏷️ สรุปตาม #แท็ก</span>
      <span id="tag-summary-collapsed-lbl" style="font-size:10px; color:var(--text-muted); font-weight:600; white-space:nowrap;">แตะเพื่อดู ▾</span>
    </summary>
    <div id="tag-summary-body" style="margin-top:10px; padding-top:8px; border-top:1px dashed var(--border-subtle);"></div>
  </details>

  <!-- Quick Add Modal (1-Screen Compact) -->
  <dialog class="app-dialog" id="quick-add-modal" closedby="any" aria-labelledby="quick-add-title">
    <h2 class="modal-title" id="quick-add-title" tabindex="-1" autofocus style="margin:0 0 8px; font-size:14.5px; text-align:left;">✏️ จดรายการใหม่</h2>
    <div id="quick-dup-wrap" class="quick-dup-wrap">
      <div class="form-lbl" style="margin-bottom:3px;">⚡ ใช้ซ้ำด่วน</div>
      <div id="quick-dup-scroll" class="quick-dup-scroll"></div>
    </div>

    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
      <div class="form-group">
        <label class="form-lbl" for="inp-date">วันที่จ่าย</label>
        <input type="date" class="form-input" id="inp-date" value="${todayDateStr}">
      </div>
      <div class="form-group">
        <label class="form-lbl" for="inp-currency">สกุลเงิน</label>
        <select class="form-input" id="inp-currency" onchange="onQuickCurrencyChange()">
          <option value="THB">🇹🇭 THB (฿)</option>
          <option value="JPY">🇯🇵 JPY (¥)</option>
          <option value="USD">🇺🇸 USD ($)</option>
          <option value="EUR">🇪🇺 EUR (€)</option>
          <option value="GBP">🇬🇧 GBP (£)</option>
          <option value="CNY">🇨🇳 CNY (¥)</option>
          <option value="KRW">🇰🇷 KRW (₩)</option>
          <option value="SGD">🇸🇬 SGD (S$)</option>
          <option value="HKD">🇭🇰 HKD (HK$)</option>
          <option value="TWD">🇹🇼 TWD (NT$)</option>
          <option value="AUD">🇦🇺 AUD (A$)</option>
          <option value="CHF">🇨🇭 CHF (Fr)</option>
          <option value="MYR">🇲🇾 MYR (RM)</option>
          <option value="VND">🇻🇳 VND (₫)</option>
        </select>
      </div>
    </div>

    <div class="form-group">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
        <label class="form-lbl" for="inp-amount" style="margin-bottom:3px;">ยอดเงิน (<span id="quick-cur-lbl">THB ฿</span>)</label>
        <span id="quick-fx-preview" style="display:none; font-size:10px; color:#38BDF8; font-weight:700; margin-bottom:3px;"></span>
      </div>
      <input type="number" step="0.01" inputmode="decimal" enterkeyhint="next" class="form-input" id="inp-amount" placeholder="เช่น 150" oninput="updateQuickFxPreview()">
    </div>

    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
      <div class="form-group">
        <label class="form-lbl" for="inp-receiver">ชื่อร้านค้า / รายการ</label>
        <input type="text" enterkeyhint="next" class="form-input" id="inp-receiver" placeholder="เช่น ข้าวกะเพรา">
      </div>
      <div class="form-group">
        <label class="form-lbl" for="inp-note">หมายเหตุ / #แท็ก</label>
        <input type="text" enterkeyhint="done" class="form-input" id="inp-note" placeholder="เช่น #ทริปญี่ปุ่น" oninput="renderTagSuggestions('quick-tag-suggest','inp-note')">
      </div>
    </div>
    <div id="quick-tag-suggest" class="tag-suggest-row"></div>

    <div class="form-group">
      <span class="form-lbl">หมวดหมู่</span>
      <div class="select-grid" id="drawer-cat-grid"></div>
    </div>

    <div class="form-group">
      <span class="form-lbl">ช่องทาง</span>
      <div class="select-grid" id="drawer-ch-grid"></div>
    </div>

    <div class="modal-btns">
      <button type="button" class="btn-modal-cancel" onclick="closeDialogById('quick-add-modal')">ยกเลิก</button>
      <button type="button" class="btn-modal-save" onclick="saveQuickAdd()">บันทึกรายการ</button>
    </div>
  </dialog>

  <div class="search-row">
    <input type="search" class="search-input" id="search-box" aria-label="ค้นหารายการ" placeholder="🔍 ค้นหาร้านค้า, โน้ต, ยอดเงิน..." oninput="handleSearch()">
    <button type="button" class="btn-scope" id="btn-scope-toggle" onclick="toggleHistoryScope()">📅 เดือนที่เลือก</button>
  </div>
  <div class="qfilter-row" id="quick-filter-row">
    <button type="button" class="qchip" data-qf="BIG" onclick="toggleQuickFilter('BIG')">💎 ≥฿1,000</button>
    <button type="button" class="qchip" data-qf="INSTALLMENT" onclick="toggleQuickFilter('INSTALLMENT')">💳 ผ่อน</button>
    <button type="button" class="qchip" data-qf="DUP" onclick="toggleQuickFilter('DUP')">⚠️ อาจซ้ำ</button>
    <button type="button" class="qchip" data-qf="LATENIGHT" onclick="toggleQuickFilter('LATENIGHT')">🌙 ดึก 21–05 น.</button>
    <button type="button" class="qchip" id="qchip-daterange" onclick="toggleDateRangeBar()">📅 ช่วงวันที่</button>
  </div>
  <div id="date-range-bar" class="daterange-bar">
    <span style="color:var(--text-muted); font-weight:600;">จาก</span>
    <input type="date" id="filter-date-from" aria-label="จากวันที่" onchange="onDateRangeChange()">
    <span style="color:var(--text-muted); font-weight:600;">ถึง</span>
    <input type="date" id="filter-date-to" aria-label="ถึงวันที่" onchange="onDateRangeChange()">
    <button type="button" class="btn-tag-scope" onclick="clearDateRangeFilter()">ล้าง</button>
  </div>

  <div class="chips-scroll" id="filter-chips-scroll">
    <button type="button" class="chip active" onclick="setFilter('ALL', this)">ทั้งหมด</button>
    <button type="button" class="chip" onclick="setFilter('🍔 อาหาร', this)">🍔 อาหาร</button>
    <button type="button" class="chip" onclick="setFilter('🏪 สะดวกซื้อ', this)">🏪 สะดวกซื้อ</button>
    <button type="button" class="chip" onclick="setFilter('🚗 เดินทาง', this)">🚗 เดินทาง</button>
    <button type="button" class="chip" onclick="setFilter('🛒 ช้อปปิ้ง', this)">🛒 ช้อปปิ้ง</button>
    <button type="button" class="chip" onclick="setFilter('💡 บิล', this)">💡 บิล</button>
    <button type="button" class="chip" onclick="setFilter('🎬 บันเทิง', this)">🎬 บันเทิง</button>
    <button type="button" class="chip" onclick="setFilter('💊 สุขภาพ', this)">💊 สุขภาพ</button>
    <button type="button" class="chip" onclick="setFilter('✈️ ท่องเที่ยว', this)">✈️ ท่องเที่ยว</button>
    <button type="button" class="chip" onclick="setFilter('🙏 ทำบุญ', this)">🙏 ทำบุญ</button>
    <button type="button" class="chip" onclick="setFilter('🏠 ครอบครัว', this)">🏠 ครอบครัว</button>
    <button type="button" class="chip" onclick="setFilter('📈 ลงทุน', this)">📈 ลงทุน</button>
    <button type="button" class="chip" onclick="setFilter('🔄 โอนตัวเอง', this)">🔄 โอนตัวเอง</button>
    <button type="button" class="chip" onclick="setFilter('📦 ทั่วไป', this)">📦 ทั่วไป</button>
    <button type="button" class="chip" onclick="setFilter('CASH', this)">💵 เงินสด</button>
    <button type="button" class="chip" onclick="setFilter('SLIP', this)">📱 โอน</button>
    <button type="button" class="chip" onclick="setFilter('CARD', this)">💳 บัตร</button>
  </div>

  <div id="hashtag-bar" class="hashtag-bar" aria-label="กรองตามแฮชแท็ก"></div>
  <div id="hashtag-summary" class="hashtag-summary">
    <span id="hashtag-summary-text"></span>
    <div style="display:flex; gap:5px; align-items:center;">
      <button type="button" id="btn-tag-scope" class="btn-tag-scope" onclick="toggleHashtagScope()">🌐 ทุกเดือน</button>
      <button type="button" class="btn-tag-scope" onclick="toggleHashtagFilter('')">✕</button>
    </div>
  </div>

  <div class="list-header-row">
    <div class="list-title">ประวัติรายการ (<span id="header-count">0</span>)</div>
    <button type="button" class="btn-export-filtered" id="btn-export-filtered" onclick="triggerExportCSV(true)">📤 Export ที่กรอง</button>
  </div>
  <div class="tx-list" id="tx-container"></div>
  <div class="dashboard-footer">crafted by <button type="button" class="footer-brand-btn" onclick="callAppAction('open_kohi')">kohi.day</button></div>

  <!-- Challenge Badges Modal -->
  <dialog class="app-dialog" id="badges-modal" closedby="any" aria-labelledby="badges-modal-title">
    <h2 class="modal-title" id="badges-modal-title" tabindex="-1" autofocus style="margin:0 0 8px; font-size:15px; text-align:left;">🏆 Challenge Badges &amp; ระดับ</h2>
    <div class="badge-rank-card" id="badge-rank-card">
      <div class="badge-rank-top">
        <div class="badge-rank-left">
          <span class="badge-rank-name" id="badge-rank-name">🌱 มือใหม่หัดจด</span>
          <span class="badge-rank-supporter-pill">👑 SUPPORTER</span>
        </div>
        <span class="badge-rank-score" id="badge-rank-score" style="white-space:nowrap;">0/36 (0%)</span>
      </div>
      <div class="badge-rank-bar"><div class="badge-rank-fill" id="badge-rank-fill" style="width:0%;"></div></div>
    </div>
    <div class="badge-tip-prompt" id="badge-tip-prompt">
      <div id="badge-tip-msg"></div>
      <div class="badge-tip-actions">
        <button type="button" class="btn-modal-save" style="flex:1; padding:6px 8px; font-size:11px;" onclick="tryBadgeAction('dev_tip')">☕ เลี้ยงกาแฟผู้พัฒนา</button>
        <button type="button" class="btn-modal-cancel" style="padding:6px 10px; font-size:11px;" onclick="dismissTipPrompt()">ไว้ทีหลัง</button>
      </div>
    </div>
    <div class="badge-filter-row">
      <button type="button" class="badge-filter-btn active" id="bf-all" onclick="setBadgeFilter('all')">ทั้งหมด (36)</button>
      <button type="button" class="badge-filter-btn" id="bf-unlocked" onclick="setBadgeFilter('unlocked')">ปลดล็อกแล้ว</button>
      <button type="button" class="badge-filter-btn" id="bf-locked" onclick="setBadgeFilter('locked')">ยังไม่ปลด</button>
    </div>
    <div class="badge-grid" id="badge-grid"></div>
    <div class="modal-btns" style="margin-top:10px;">
      <button type="button" class="btn-modal-cancel" style="width:100%;" onclick="closeDialogById('badges-modal')">ปิดหน้าต่าง</button>
    </div>
  </dialog>

  <!-- Transaction Action Sheet Modal -->
  <dialog class="app-dialog" id="tx-action-modal" closedby="any" aria-labelledby="tx-action-title">
    <h2 class="modal-title" id="tx-action-title" tabindex="-1" autofocus style="margin:0 0 4px; font-size:14.5px; text-align:left;">จัดการรายการ</h2>
    <div class="modal-desc" id="tx-action-desc" style="text-align:left; margin-bottom:8px;"></div>
    <div class="tx-action-list">
      <button type="button" class="tx-action-btn" onclick="runTxAction('dup')">📋 คัดลอกรายการ </button>
      <button type="button" class="tx-action-btn" onclick="runTxAction('edit')">✏️ แก้ไขรายละเอียด</button>
      <button type="button" class="tx-action-btn danger" onclick="runTxAction('del')">🗑️ ลบรายการนี้</button>
    </div>
    <div class="modal-btns" style="margin-top:10px;">
      <button type="button" class="btn-modal-cancel" style="width:100%;" onclick="closeDialogById('tx-action-modal')">ปิด</button>
    </div>
  </dialog>

  <!-- FAQ Confirmation Before Feedback Form -->
  <dialog class="app-dialog" id="faq-confirm-modal" closedby="any" aria-labelledby="faq-confirm-title">
    <h2 class="modal-title" id="faq-confirm-title" tabindex="-1" autofocus style="margin:0 0 6px; font-size:14.5px; text-align:left;">📋 ตรวจสอบ FAQ ก่อนแจ้งปัญหา</h2>
    <div class="modal-desc" style="text-align:left; font-size:11.5px; line-height:1.5; margin-bottom:10px;">
      โปรดตรวจสอบว่าปัญหาที่คุณพบมีอยู่ในโพสต์รวมคำตอบ (FAQ) บนกลุ่ม Facebook แล้วหรือยังครับ เช่น กรณีเปิด LINE ค้างไว้แล้ว Notify ไม่เด้ง หรือการตั้งค่า Shortcuts
    </div>
    <button type="button" class="btn-backup" style="width:100%; margin-bottom:8px; font-size:11.5px;" onclick="openFbFaqPost()">📖 เปิดดูเคส FAQ บน Facebook ↗</button>
    <div class="modal-btns" style="margin-top:4px;">
      <button type="button" class="btn-modal-cancel" onclick="closeDialogById('faq-confirm-modal')">กลับไปดู</button>
      <button type="button" class="btn-modal-save" onclick="confirmSubmitProblemFeedback()">✅ อ่านแล้ว • เปิดฟอร์ม</button>
    </div>
  </dialog>

  <!-- Delete Dialog -->
  <dialog class="app-dialog" id="confirm-modal" closedby="any" aria-labelledby="m-title">
    <h2 class="modal-title" id="m-title" tabindex="-1" autofocus>ยืนยันการลบรายการ</h2>
    <div class="modal-desc" id="m-desc">คุณต้องการลบรายการนี้หรือไม่?</div>
    <div class="modal-btns">
      <button type="button" class="btn-modal-cancel" onclick="closeDialogById('confirm-modal')">ยกเลิก</button>
      <button type="button" class="btn-modal-danger" onclick="confirmAction()">ยืนยันลบ</button>
    </div>
  </dialog>

  <!-- Quick Category Pill Dialog -->
  <dialog class="app-dialog" id="edit-cat-modal" closedby="any" aria-labelledby="edit-cat-title">
    <h2 class="modal-title" id="edit-cat-title" tabindex="-1" autofocus>🏷️ แก้ไขหมวดหมู่</h2>
    <div class="modal-desc" id="edit-cat-desc">เลือกหมวดหมู่ที่ต้องการ</div>
    <div class="select-grid" id="edit-cat-grid"></div>
    <div class="modal-hint">🧠 ระบบจะจำหมวดหมู่นี้ให้ผู้รับรายนี้อัตโนมัติในครั้งถัดไป</div>
    <div class="modal-btns">
      <button type="button" class="btn-modal-cancel" onclick="closeDialogById('edit-cat-modal')">ปิด</button>
    </div>
  </dialog>

  <!-- Full Item Edit Dialog -->
  <dialog class="app-dialog" id="edit-item-modal" closedby="any" aria-labelledby="edit-item-title">
    <div class="edit-head-row">
      <h2 class="modal-title" id="edit-item-title" tabindex="-1" autofocus>✏️ แก้ไขข้อมูลรายการ</h2>
      <button type="button" class="btn-flag-mini" onclick="reportEditItemIssue()">🚩 แจ้งปัญหา</button>
    </div>

    <div style="display:grid; grid-template-columns:1.25fr 1fr; gap:8px;">
      <div class="form-group">
        <label class="form-lbl" for="edit-inp-date">วันที่จ่าย</label>
        <input type="date" class="form-input" id="edit-inp-date">
      </div>
      <div class="form-group">
        <label class="form-lbl" for="edit-inp-time">เวลา (HH:MM)</label>
        <input type="time" class="form-input" id="edit-inp-time">
      </div>
    </div>

    <div class="form-group">
      <label class="form-lbl" for="edit-inp-amount">ยอดเงิน (บาท)</label>
      <div class="split-toggle-row">
        <input type="number" step="0.01" inputmode="decimal" class="form-input" id="edit-inp-amount" placeholder="เช่น 150" oninput="onEditAmountInput()">
        <button type="button" class="btn-split-toggle" onclick="toggleSplitBillPanel()">✂️ หารบิล</button>
        <button type="button" class="btn-split-toggle" onclick="toggleInstallmentPanel()">💳 ผ่อน</button>
      </div>
    </div>

    <div id="split-bill-panel" class="split-box">
      <div class="split-top">
        <div class="split-stepper">
          <button type="button" class="split-step-btn" onclick="stepSplitPeople(-1)">−</button>
          <span id="split-people-label" style="font-size:11.5px; font-weight:700;">2 คน</span>
          <button type="button" class="split-step-btn" onclick="stepSplitPeople(1)">+</button>
        </div>
        <div class="split-per" id="split-per-person">คนละ ฿0.00</div>
      </div>
      <div class="split-actions">
        <button type="button" class="btn-split-act btn-split-qr" onclick="applySplitToQr()">📱 สร้าง QR ทวงเงิน</button>
        <button type="button" class="btn-split-act btn-split-apply" onclick="applySplitToEditAmount()">✂️ ปรับยอดเป็นยอดเรา</button>
      </div>
    </div>

    <div id="installment-panel" class="split-box">
      <div class="split-top">
        <div class="split-stepper">
          <button type="button" class="split-step-btn" onclick="stepInstallmentMonths(-1)">−</button>
          <span id="inst-months-label" style="font-size:11.5px; font-weight:700;">3 เดือน</span>
          <button type="button" class="split-step-btn" onclick="stepInstallmentMonths(1)">+</button>
        </div>
        <div class="split-per" id="inst-per-month">งวดละ ฿0.00</div>
      </div>
      <div style="font-size:10.5px; color:var(--text-muted); margin-bottom:7px;">ระบบจะแยกเป็นรายการล่วงหน้ารายเดือนให้อัตโนมัติ</div>
      <button type="button" class="btn-split-act btn-split-apply" style="width:100%;" onclick="applyInstallmentSplit()">💳 แบ่งผ่อนล่วงหน้า</button>
    </div>

    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
      <div class="form-group">
        <label class="form-lbl" for="edit-inp-receiver">ชื่อร้านค้า (Alias)</label>
        <input type="text" class="form-input" id="edit-inp-receiver" placeholder="เช่น ร้านกาแฟ">
      </div>
      <div class="form-group">
        <label class="form-lbl" for="edit-inp-note">หมายเหตุ / #แท็ก</label>
        <input type="text" class="form-input" id="edit-inp-note" placeholder="เช่น #ทริปญี่ปุ่น" oninput="renderTagSuggestions('edit-tag-suggest','edit-inp-note')">
      </div>
    </div>
    <div id="edit-tag-suggest" class="tag-suggest-row"></div>

    <div class="form-group">
      <span class="form-lbl">หมวดหมู่</span>
      <div class="select-grid" id="edit-item-cat-grid"></div>
    </div>

    <div class="modal-hint">🧠 แก้ชื่อร้าน/หมวดหมู่ ระบบจำให้อัตโนมัติ</div>

    <div class="modal-btns">
      <button type="button" class="btn-modal-cancel" onclick="closeDialogById('edit-item-modal')">ยกเลิก</button>
      <button type="button" class="btn-modal-save" onclick="saveEditItem()">บันทึก</button>
    </div>
  </dialog>

  <!-- PromptPay Receive QR Dialog (100% Offline EMVCo SVG) -->
  <dialog class="app-dialog" id="qr-modal" closedby="any" aria-labelledby="qr-modal-title">
    <h2 class="modal-title" id="qr-modal-title" tabindex="-1" autofocus>📲 QR รับเงิน PromptPay</h2>
    <div class="modal-desc">สร้าง QR ในเครื่อง 100% • สแกนโอนได้ทุกธนาคาร</div>

    <div id="qr-empty-state" style="display:none;">
      <div class="pp-empty-box">
        <div style="font-size:24px; margin-bottom:6px;">📲</div>
        <div style="font-size:12px; font-weight:700; color:#F8FAFC; margin-bottom:4px;">ยังไม่ได้ผูกเลข PromptPay</div>
        <div style="font-size:10px; color:#94A3B8; line-height:1.4;">ใส่เบอร์มือถือ 10 หลัก หรือเลขบัตรประชาชน 13 หลักในหน้าตั้งค่า (ข้อมูลเก็บในเครื่องของคุณเท่านั้น)</div>
      </div>
      <div class="modal-btns">
        <button type="button" class="btn-modal-cancel" onclick="closeDialogById('qr-modal')">ปิด</button>
        <button type="button" class="btn-modal-save" onclick="jumpToPromptPaySettings()">⚙️ ตั้งค่าเลย</button>
      </div>
    </div>

    <div id="qr-ready-state" style="display:none;">
      <div class="pp-qr-card">
        <div class="pp-qr-banner">🇹🇭 PromptPay • พร้อมเพย์</div>
        <div class="pp-qr-svg-wrap" id="pp-qr-svg-wrap"></div>
        <div class="pp-qr-meta">
          <div class="pp-disp-name" id="pp-disp-name" style="display:none;"></div>
          <div class="pp-disp-id-row">
            <span id="pp-disp-id"></span>
            <button type="button" class="btn-pp-eye" id="btn-pp-eye" aria-label="แสดงหรือซ่อนเลขเต็ม" onclick="toggleMaskPromptPayId()">👁️</button>
          </div>
          <div><span class="pp-disp-amt" id="pp-disp-amt"></span></div>
        </div>
      </div>

      <div class="form-group" style="margin-bottom:8px;">
        <label class="form-lbl" for="inp-qr-amount">💰 ระบุยอดเงินที่จะรับ (บาท • เว้นว่าง = โอนกี่บาทก็ได้)</label>
        <div class="pp-amt-row">
          <input type="number" step="0.01" min="0" inputmode="decimal" enterkeyhint="done" class="form-input" id="inp-qr-amount" placeholder="เช่น 145" oninput="updatePromptPayQrLive()">
          <button type="button" class="btn-pp-clear" id="btn-clear-qr-amt" onclick="clearPromptPayAmount()">ล้าง</button>
        </div>
      </div>

      <div class="modal-btns">
        <button type="button" class="btn-modal-cancel" id="btn-qr-back-edit" style="display:none;" onclick="backFromQrToEdit()">← กลับแก้ไข</button>
        <button type="button" class="btn-modal-cancel" onclick="jumpToPromptPaySettings()">⚙️ แก้บัญชี</button>
        <button type="button" class="btn-modal-save" onclick="closeDialogById('qr-modal')">ปิด QR</button>
      </div>
    </div>
  </dialog>

  <!-- Clean 4-Tab Settings Dialog (General / Data / Update & Feedback / About) -->
  <dialog class="app-dialog" id="settings-modal" closedby="any" aria-labelledby="settings-title">
    <h2 class="modal-title" id="settings-title" tabindex="-1" autofocus>⚙️ ตั้งค่าระบบ</h2>
    <div class="modal-desc" style="margin-bottom:10px;">ข้อมูลทั้งหมดเก็บใน iCloud Drive ส่วนตัวของคุณ 100%</div>

    <div class="settings-tabs" role="tablist" aria-label="หมวดการตั้งค่า">
      <button type="button" role="tab" class="settings-tab active" id="stab-general" aria-selected="true" onclick="switchSettingsTab('general')">⚙️ ทั่วไป</button>
      <button type="button" role="tab" class="settings-tab" id="stab-data" aria-selected="false" onclick="switchSettingsTab('data')">💾 ข้อมูล</button>
      <button type="button" role="tab" class="settings-tab" id="stab-help" aria-selected="false" onclick="switchSettingsTab('help')">🔄 อัปเดต</button>
      <button type="button" role="tab" class="settings-tab" id="stab-about" aria-selected="false" onclick="switchSettingsTab('about')">☕ เกี่ยวกับ</button>
    </div>

    <!-- Tab 1: General (PromptPay + Monthly Budget) -->
    <div class="settings-pane active" id="spane-general">
      <details class="settings-card" id="gen-det-pp" style="padding:0; overflow:hidden;">
        <summary style="list-style:none; cursor:pointer; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:8px; user-select:none;">
          <span style="font-size:12px; font-weight:700; color:var(--text-primary);">📲 ผูก QR รับเงิน (PromptPay)</span>
          <span id="gen-sum-pp" style="font-size:10.5px; font-weight:600; color:var(--text-muted);">ยังไม่ผูก ▾</span>
        </summary>
        <div style="padding:10px 14px 12px; border-top:1px dashed var(--border-subtle);">
          <div class="form-group" style="margin-bottom:7px;">
            <label class="form-lbl" for="inp-pp-id">เบอร์มือถือ (10 หลัก) หรือ เลขบัตรประชาชน (13 หลัก)</label>
            <input type="tel" inputmode="numeric" enterkeyhint="next" class="form-input" id="inp-pp-id" placeholder="เช่น 0812345678 หรือเลข 13 หลัก">
            <div class="pp-err-msg" id="pp-err-msg"></div>
          </div>
          <div class="form-group" style="margin-bottom:0;">
            <label class="form-lbl" for="inp-pp-name">ชื่อแสดงใต้ QR (ไม่บังคับ)</label>
            <input type="text" enterkeyhint="done" class="form-input" id="inp-pp-name" placeholder="เช่น ชื่อเล่น หรือ ชื่อร้าน">
          </div>
          <label class="switch-row" for="inp-show-widget-qr">
            <span class="switch-meta">
              <span class="switch-title">📱 แสดง QR รับเงินบน Widget</span>
              <span class="switch-sub">หากให้แสดงผลทันทีให้บันทึกและกด Close แอปนี้ด้วย</span>
            </span>
            <input type="checkbox" class="visually-hidden" id="inp-show-widget-qr" checked>
            <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
          </label>
        </div>
      </details>

      <details class="settings-card" id="gen-det-budget" style="padding:0; overflow:hidden;">
        <summary style="list-style:none; cursor:pointer; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:8px; user-select:none;">
          <span style="font-size:12px; font-weight:700; color:var(--text-primary);">🎯 เป้างบรายจ่ายต่อเดือน</span>
          <span id="gen-sum-budget" style="font-size:10.5px; font-weight:600; color:var(--text-muted);">ปิด ▾</span>
        </summary>
        <div style="padding:10px 14px 12px; border-top:1px dashed var(--border-subtle);">
          <div class="form-group" style="margin-bottom:0;">
            <label class="form-lbl" for="inp-budget">วงเงินงบต่อเดือน (บาท • ใส่ 0 เพื่อปิด • ไม่นับหมวดลงทุน)</label>
            <input type="number" step="100" inputmode="decimal" enterkeyhint="done" class="form-input" id="inp-budget" placeholder="เช่น 15000">
          </div>
        </div>
      </details>

      <details class="settings-card" id="gen-det-cycle" style="padding:0; overflow:hidden;">
        <summary style="list-style:none; cursor:pointer; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:8px; user-select:none;">
          <span style="font-size:12px; font-weight:700; color:var(--text-primary);">📅 รอบเดือน </span>
          <span id="gen-sum-cycle" style="font-size:10.5px; font-weight:600; color:var(--text-muted);">ปฏิทินปกติ ▾</span>
        </summary>
        <div style="padding:10px 14px 12px; border-top:1px dashed var(--border-subtle);">
          <div class="theme-toggle-group" role="group" aria-label="เลือกรอบเดือน">
            <button type="button" class="theme-opt-btn active" id="btn-cycle-cal" onclick="selectCycleMode('calendar')">🗓️ ปฏิทินปกติ</button>
            <button type="button" class="theme-opt-btn" id="btn-cycle-pay" onclick="selectCycleMode('payday')">💰 ตามวันเงินเดือนออก</button>
          </div>
          <div id="payday-config-wrap" style="display:none; margin-top:8px;">
            <label class="form-lbl" for="inp-payday-date">วันเงินเดือนออกของทุกเดือน (1–31)</label>
            <input type="number" min="1" max="31" inputmode="numeric" class="form-input" id="inp-payday-date" placeholder="เช่น 25, 27, 30" oninput="updateCyclePreview()">
          </div>
          <div class="settings-note" id="cycle-preview-note" style="margin:6px 0 0;">รอบปัจจุบัน: วันที่ 1 ถึงสิ้นเดือน</div>
        </div>
      </details>

      <details class="settings-card" id="gen-det-theme" style="padding:0; overflow:hidden;">
        <summary style="list-style:none; cursor:pointer; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:8px; user-select:none;">
          <span style="font-size:12px; font-weight:700; color:var(--text-primary);">🎨 Theme การแสดงผล </span>
          <span id="gen-sum-theme" style="font-size:10.5px; font-weight:600; color:var(--text-muted);">🌙 Dark ▾</span>
        </summary>
        <div style="padding:10px 14px 12px; border-top:1px dashed var(--border-subtle);">
          <div class="theme-toggle-group" role="group" aria-label="เลือกธีม">
            <button type="button" class="theme-opt-btn active" id="btn-theme-dark" onclick="selectThemeOption('dark')">🌙 Dark</button>
            <button type="button" class="theme-opt-btn" id="btn-theme-light" onclick="selectThemeOption('light')">☀️ Light</button>
          </div>
          <div class="settings-note" style="margin:6px 0 0;">กด close แอปเพื่ออัพเดททันที</div>
        </div>
      </details>

      <details class="settings-card" id="gen-det-cats" style="padding:0; overflow:hidden;">
        <summary style="list-style:none; cursor:pointer; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:8px; user-select:none;">
          <span style="font-size:12px; font-weight:700; color:var(--text-primary);">🏷️ หมวดหมู่กำหนดเอง</span>
          <span id="gen-sum-cats" style="font-size:10.5px; font-weight:600; color:var(--text-muted);">0 หมวด ▾</span>
        </summary>
        <div style="padding:10px 14px 12px; border-top:1px dashed var(--border-subtle);">
          <div style="display:flex; gap:6px; margin-bottom:8px;">
            <input type="text" class="form-input" id="inp-new-cat" placeholder="เช่น 🐶 สัตว์เลี้ยง" style="flex:1;">
            <button type="button" class="btn-modal-save" style="padding:0 12px; white-space:nowrap;" onclick="addCustomCategory()">+ เพิ่ม</button>
          </div>
          <div id="custom-cat-list" style="display:flex; flex-direction:column; gap:5px;"></div>
        </div>
      </details>

      <button type="button" class="btn-modal-save" style="width:100%; margin-top:2px;" onclick="saveGeneralSettings()">💾 บันทึกการตั้งค่า</button>
    </div>

    <!-- Tab 2: Data (Export CSV + JSON Backup/Restore + Merchant Memory) -->
    <div class="settings-pane" id="spane-data">
      <div class="settings-card">
        <div class="settings-sub-title">
          <span>📊 ส่งออกตารางรายงาน (.csv)</span>
          <span style="font-size:9.5px; color:#64748B; font-weight:600;" id="settings-csv-count">0 รายการ</span>
        </div>
        <div class="settings-note">เปิดดูและวิเคราะห์ต่อใน Excel, Numbers หรือ Google Sheets</div>
        <button type="button" class="btn-backup primary-csv" id="btn-settings-csv" onclick="triggerExportCSV()">📤 ส่งออกไฟล์ CSV</button>
      </div>

      <div class="settings-card">
        <div class="settings-sub-title"><span>💾 สำรองและกู้คืนฐานข้อมูล (.json)</span></div>
        <div class="settings-note">ย้ายเครื่องหรือเก็บไฟล์สำรองครบทั้งประวัติรายการและการตั้งค่า</div>
        <div class="backup-grid">
          <button type="button" class="btn-backup" onclick="callAppAction('export_json')">📤 สำรอง JSON</button>
          <button type="button" class="btn-backup" onclick="callAppAction('import_json')">📥 นำเข้า JSON</button>
        </div>
        <label class="switch-row" for="inp-auto-archive" style="margin-top:10px;">
          <span class="switch-meta">
            <span class="switch-title">🗄️ แยกเก็บข้อมูลเก่าอัตโนมัติ (18 เดือน)</span>
            <span class="switch-sub">ปิดไว้เพื่อเก็บทุกรายการไว้ใน iPhone (ระบบจะเตือนเมื่อมีข้อมูลเก่ากว่า 18 เดือน เกิน 1,000 รายการ หรือไฟล์เกิน 1.5 MB)</span>
          </span>
          <input type="checkbox" class="visually-hidden" id="inp-auto-archive" onchange="toggleAutoArchiveSetting(this.checked)">
          <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
        </label>
        <div class="settings-note archive-footnote">
          🗄️ หากเปิดไว้ ระบบจะย้ายรายการเก่ากว่า 18 เดือนไปเก็บใน <code>expense_archive_YYYY.json</code> อัตโนมัติ
        </div>
      </div>

      <div class="settings-card">
        <details class="mem-details" id="mem-details">
          <summary>
            <span>🧠 ร้านค้าที่จำอัตโนมัติ (<span id="mem-count">0</span>)</span>
            <span class="mem-chevron">▸</span>
          </summary>
          <div class="mem-body">
            <div style="margin-bottom:5px;">
              <span style="font-size:9.5px; color:#8E95A5;">จับคู่ชื่อร้านและหมวดหมู่อัตโนมัติ</span>
            </div>
            <div class="mem-list" id="mem-list"></div>
          </div>
        </details>
      </div>
    </div>

    <!-- Tab 3: Update Check & Problem Report -->
    <div class="settings-pane" id="spane-help">
      <!-- Card A: Update Check -->
      <div class="settings-card">
        <div class="settings-sub-title">
          <span>🔄 เช็กอัปเดตสคริปต์</span>
          <span style="font-size:9.5px; color:#38BDF8; font-weight:700;">v${APP_VERSION}</span>
        </div>
        <div class="settings-note">อ่านเลขเวอร์ชันล่าสุดจากไฟล์ต้นทางบน kohi.day โดยตรง</div>
        <button type="button" class="btn-backup" id="btn-check-update" style="width:100%;" onclick="triggerCheckUpdate()">🔍 เช็กเวอร์ชันล่าสุด</button>
        <button type="button" class="btn-modal-save" id="btn-run-update-sc" style="width:100%; margin-top:6px; font-size:11.5px;" onclick="runUpdateShortcut()">⚡ อัปเดตเวอร์ชันทันที</button>

        <div id="update-status-box" style="display:none; margin-top:8px; padding:9px 10px; border-radius:10px; border:1px solid var(--border-subtle); background:rgba(56,189,248,0.06); font-size:10.5px; line-height:1.45;"></div>

        <div id="update-copied-steps" style="display:none; margin-top:8px; padding:10px; border-radius:10px; border:1px solid rgba(52,211,153,0.38); background:rgba(16,185,129,0.10); font-size:10.5px; line-height:1.55;">
          <div style="font-weight:700; color:#34D399; margin-bottom:4px;">✅ คัดลอกโค้ดล่าสุดแล้ว! วางโค้ดทับได้ทันที</div>
          <div style="color:var(--text-secondary);">
            1. แตะปุ่ม <b>Close</b> หรือปิดหน้าต่างนี้<br>
            2. เปิดแอป <b>Scriptable</b> แล้วแตะเข้าสคริปต์ <code>${scriptName}</code><br>
            3. แตะในโค้ด → <b>Select All</b> (เลือกทั้งหมด) → <b>Paste</b> (วางทับ)<br>
            4. กด <b>Done</b> มุมบนขวา — เสร็จเรียบร้อย!
          </div>
        </div>
      </div>

      <!-- Card B: Feedback / Problem Slip & Notification -->
      <div class="settings-card">
        <div class="settings-sub-title"><span>🐞 แจ้งสลิป / Notification มีปัญหา</span></div>
        <div class="settings-note" style="margin-bottom:8px;">วางข้อความดิบจาก Notification หรือสลิป  แล้วส่งเข้า Google Form เพื่อให้ทีมแก้อัปเดตให้ตรงจุด</div>

        <div class="form-group" style="margin-bottom:8px;">
          <label class="form-lbl" for="fb-case-type">1. ประเภทของเคสที่เจอ</label>
          <select class="form-input" id="fb-case-type" style="font-size:11px; padding:7px 9px;" onchange="onFeedbackCaseTypeChange()">
            <option value="✅ ควรบันทึก แต่ระบบข้ามไม่บันทึกให้ (เช่น สลิปธนาคารใหม่, Notification รูดบัตรที่ระบบอ่านไม่ออก)">✅ ควรบันทึก แต่ระบบข้ามไม่บันทึกให้</option>
            <option value="🚫 ไม่ควรบันทึก แต่ระบบเผลอบันทึกเข้ามา">🚫 ไม่ควรบันทึก แต่ระบบเผลอบันทึกเข้ามา</option>
            <option value="✏️ บันทึกเข้าแล้ว แต่อ่านข้อมูลผิด">✏️ บันทึกเข้าแล้ว แต่อ่านข้อมูลผิด</option>
            <option value="💡 เสนอแนะฟีเจอร์ / ปัญหาการใช้งานทั่วไป">💡 เสนอแนะฟีเจอร์ / ปัญหาการใช้งานทั่วไป</option>
          </select>
          <div id="fb-skip-faq-note" style="margin-top:6px; padding:8px 9px; border-radius:9px; border:1px solid rgba(245,158,11,0.4); background:rgba(245,158,11,0.1); font-size:10px; line-height:1.45; color:var(--text-primary);">
            💡 <b>เช็กก่อนแจ้ง:</b> หากเป็นข้อความใน <b>LINE</b> (เช่น บัตร UOB) ระบบจะอ่านเฉพาะ <b>Notification ที่เด้งเตือน</b> ไม่ได้อ่านแชทใน LINE โดยตรง — ถ้าเปิดแอป LINE ค้างไว้ iOS จะไม่เด้ง Notify จึงไม่บันทึกครับ
            <div style="margin-top:4px;"><button type="button" onclick="openFbFaqPost()" style="background:none; border:none; padding:0; color:#38BDF8; font-weight:700; font-size:10px; cursor:pointer; text-decoration:underline;">📖 ดูเคส FAQ ที่พบบ่อยบน Facebook ↗</button></div>
          </div>
        </div>

        <div class="form-group" style="margin-bottom:8px;">
          <label class="form-lbl" for="fb-channel">2. ช่องทางที่เกิดปัญหา</label>
          <select class="form-input" id="fb-channel" style="font-size:11px; padding:7px 9px;">
            <option value="🔔 Notification / SMS บัตรเครดิต">🔔 Notification / SMS บัตรเครดิต</option>
            <option value="🖼️ สลิปรูปภาพ (e-Slip)">🖼️ สลิปรูปภาพ (e-Slip)</option>
            <option value="🏦 Notification แจ้งเตือนบัญชี (LINE / แอปธนาคาร)">🏦 Notification แจ้งเตือนบัญชี (LINE / แอปธนาคาร)</option>
            <option value="📱 หน้า Dashboard / Widget">📱 หน้า Dashboard / Widget</option>
          </select>
        </div>

        <div class="form-group" style="margin-bottom:8px;">
          <label class="form-lbl" for="fb-raw-text">3. ข้อความดิบจาก Notification / สลิปโอน</label>
          <textarea class="form-input" id="fb-raw-text" rows="3" placeholder="วางข้อความจาก Notification หรือข้อความจากสลิปที่นี่..." style="font-size:11px; resize:vertical; min-height:66px; line-height:1.4;"></textarea>
        </div>

        <button type="button" class="btn-modal-save" style="width:100%; font-size:11.5px; margin-bottom:6px;" onclick="submitProblemFeedback()">📤 เปิด Google Form เพื่อส่งเคส ↗</button>
        <button type="button" class="btn-backup" style="width:100%; font-size:11.5px;" onclick="USE_LIVE_BRIDGE ? callAppAction('open_fb_group') : window.open('https://www.facebook.com/groups/2242791877115762', '_blank')">👥 เข้ากลุ่ม Facebook แจ้งปัญหา/พูดคุย ↗</button>
      </div>
    </div>

    <!-- Tab 4: About Us & Share with Friends -->
    <div class="settings-pane" id="spane-about">
      <div class="settings-card">
        <div class="settings-sub-title"><span>🎁 ชวนเพื่อนใช้ SlipDashboard</span></div>
        <div class="settings-note">ส่งต่อให้เพื่อนใช้งานฟรี จดรายจ่ายจากสลิปอัตโนมัติบน iPhone</div>
        <div class="share-link-pill">https://go.kohi.day/slip-dashboard</div>
        <div class="backup-grid">
          <button type="button" class="btn-modal-save" style="padding:8px 6px; font-size:10.5px;" onclick="shareAppWithFriends()">📤 แชร์ให้เพื่อน</button>
          <button type="button" class="btn-backup" id="btn-copy-share" onclick="copyShareLink()">📋 คัดลอกลิงก์</button>
        </div>
      </div>

      <details class="settings-card" id="dev-tip-details" style="padding:0; overflow:hidden;" ontoggle="if(this.open) selectTipTier(selectedTipTier)">
        <summary style="list-style:none; cursor:pointer; padding:14px 16px; display:flex; align-items:center; justify-content:space-between; gap:10px; user-select:none;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-size:18px;">☕</span>
            <div style="text-align:left;">
              <div style="font-size:13px; font-weight:700; color:var(--text-primary);">เลี้ยงกาแฟทีมพัฒนา</div>
              <div style="font-size:10.5px; color:var(--text-muted);">แตะเพื่อเปิด QR PromptPay</div>
            </div>
          </div>
          <span style="font-size:11px; font-weight:700; color:#38BDF8; background:rgba(56,189,248,0.12); border:1px solid rgba(56,189,248,0.3); padding:4px 10px; border-radius:999px;">เลือกไซส์ ▾</span>
        </summary>
        <div style="padding:12px 16px 16px; text-align:center; border-top:1px dashed var(--border-subtle);">
          <div style="display:grid; grid-template-columns:repeat(4,1fr); gap:6px; margin-bottom:12px;">
            <button type="button" class="btn-backup dev-tip-tier" data-tier="0" onclick="selectTipTier(0)" style="padding:8px 4px; font-size:11px; font-weight:700;">✨ ตามใจ</button>
            <button type="button" class="btn-backup dev-tip-tier" data-tier="49" onclick="selectTipTier(49)" style="padding:8px 4px; font-size:11px; font-weight:700;">☕ 49฿</button>
            <button type="button" class="btn-backup dev-tip-tier" data-tier="99" onclick="selectTipTier(99)" style="padding:8px 4px; font-size:11px; font-weight:700;">🧋 99฿</button>
            <button type="button" class="btn-backup dev-tip-tier" data-tier="199" onclick="selectTipTier(199)" style="padding:8px 4px; font-size:11px; font-weight:700;">🍰 199฿</button>
          </div>
          <div style="background:#FFFFFF; border-radius:16px; padding:14px 12px 12px; border:1px solid rgba(15,23,42,0.08); max-width:236px; margin:0 auto 10px;">
            <div style="font-size:11px; font-weight:800; color:#0F172A; margin-bottom:6px;">PromptPay • SlipDashboard</div>
            <div class="pp-qr-svg-wrap" id="dev-tip-qr-wrap" style="width:176px; height:176px; margin:0 auto;"></div>
            <div id="dev-tip-tier-label" style="font-size:11.5px; font-weight:700; color:#0284C7; margin-top:8px;">☕ Espresso • ฿49.00</div>
          </div>
          <button type="button" class="btn-modal-save" id="btn-save-tip-qr" onclick="saveTipQrToDevice()" style="width:100%;">💾 บันทึก QR ลง Photos</button>
        </div>
      </details>

      <div class="settings-card">
        <span class="about-badge">☕ Crafted by kohi.day</span>
        <div class="settings-sub-title" style="margin-bottom:4px;"><span>เกี่ยวกับเรา • SlipDashboard v${APP_VERSION}</span></div>
        <div class="settings-note" style="margin-bottom:8px;">
          โปรเจกต์เล็กๆ จากทีมโรงคั่วกาแฟพิเศษ <strong style="color:#E2E8F0;">kohi.day</strong> ที่ตั้งใจทำแจกให้ทุกคนใช้ฟรี 100% ไม่มีโฆษณา และปลอดภัยที่สุดเพราะข้อมูลการเงินทั้งหมดเก็บอยู่ใน iCloud Drive ส่วนตัวของคุณเอง
        </div>
        <div class="settings-note" style="margin-bottom:8px; padding-top:6px; border-top:1px dashed var(--border-subtle); font-size:10px;">
          ⚖️ สัญญาอนุญาต <strong>CC BY-NC-SA 4.0</strong> • ใช้งานและดัดแปลงได้ฟรี (ห้ามนำไปจำหน่ายเชิงพาณิชย์ และโปรดคงเครดิต kohi.day)
        </div>
        <button type="button" class="btn-backup" onclick="callAppAction('open_kohi')">🌐 แวะชมโรงคั่วกาแฟ kohi.day ↗</button>
      </div>
    </div>

    <div class="modal-btns">
      <button type="button" class="btn-modal-cancel" onclick="closeDialogById('settings-modal')">ปิดหน้าต่าง</button>
    </div>
  </dialog>

  <!-- CSV Export Dialog Fallback -->
  <dialog class="app-dialog" id="export-modal" closedby="any" aria-labelledby="export-title">
    <h2 class="modal-title" id="export-title" tabindex="-1" autofocus>📤 ส่งออกไฟล์ CSV</h2>
    <div class="modal-desc">ข้อมูลรายจ่ายทั้งหมดในรูปแบบ CSV</div>
    <textarea class="export-textarea" id="export-text" readonly aria-label="ข้อมูล CSV"></textarea>
    <div class="modal-btns">
      <button type="button" class="btn-modal-cancel" onclick="closeDialogById('export-modal')">ปิด</button>
      <button type="button" class="btn-modal-save" id="btn-copy-csv" onclick="copyCsvText()">📋 คัดลอกข้อมูล</button>
    </div>
  </dialog>

  <script>
    let appData = ${dataJson};
    let appSettings = ${settingsJson};
    const CLIENT_FX_RATES = ${fxRatesJson};
    const QUICK_CURRENCY_META = {
      THB: { label: 'THB ฿', ph: 'เช่น 150' },
      JPY: { label: 'JPY ¥', ph: 'เช่น 1000' },
      USD: { label: 'USD $', ph: 'เช่น 25' },
      EUR: { label: 'EUR €', ph: 'เช่น 20' },
      GBP: { label: 'GBP £', ph: 'เช่น 15' },
      CNY: { label: 'CNY ¥', ph: 'เช่น 100' },
      KRW: { label: 'KRW ₩', ph: 'เช่น 15000' },
      SGD: { label: 'SGD S$', ph: 'เช่น 20' },
      HKD: { label: 'HKD HK$', ph: 'เช่น 100' },
      TWD: { label: 'TWD NT$', ph: 'เช่น 300' },
      AUD: { label: 'AUD A$', ph: 'เช่น 25' },
      CHF: { label: 'CHF Fr', ph: 'เช่น 20' },
      MYR: { label: 'MYR RM', ph: 'เช่น 30' },
      VND: { label: 'VND ₫', ph: 'เช่น 100000' }
    };
    const CLIENT_APP_VERSION = "${APP_VERSION}";
    const FEEDBACK_FORM_BASE = "${FEEDBACK_FORM_BASE}";
    let currentChartMode = '7d';
    let currentChartType = 'expense';
    let currentCategory = '🍔 อาหาร';
    let currentChannel = '💵 เงินสด';
    let activeFilter = 'ALL';
    let searchQuery = '';
    let visibleHistoryLimit = 20;
    let showAllMonthsInList = false;
    let showAllCategories = false;
    let breakdownTab = 'category';
    let isBreakdownCollapsed = false;
    let pendingCatBarAnim = true;
    const CAT_COLLAPSE_STORAGE_KEY = 'slip_cat_collapsed_v1';
    let selectedThemeDraft = (appSettings && appSettings.theme === 'light') ? 'light' : 'dark';
    let pendingEntranceAnim = true;
    let pendingBarAnim = true;
    const REDUCED_MOTION_MQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    const SCRIPT_NAME = "${scriptName}";
    const INVEST_CAT = '📈 ลงทุน';
    const SELF_TRANSFER_CAT = '🔄 โอนตัวเอง';

    const THAI_MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
    const THAI_MONTHS_FULL = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];

    const nowInit = new Date();
    const currentRealYM = nowInit.getFullYear() + '-' + String(nowInit.getMonth() + 1).padStart(2, '0');
    function getCurrentCycleYM() {
      return getBillingCycleKeyForDate(new Date(), appSettings);
    }

    function getMaxNavYM() {
      let maxYM = getCurrentCycleYM();
      (appData || []).forEach(r => {
        const k = getBillingCycleKeyForDate(r.date, appSettings);
        if (k > maxYM) maxYM = k;
      });
      return maxYM;
    }

    function formatCycleRangeShort(ym) {
      const cfg = normalizeCycleConfig(appSettings);
      if (cfg.cycleMode !== 'payday') return '';
      const info = getBillingCycleForKey(ym, appSettings);
      const s = info.start;
      const e = info.end;
      return s.getDate() + ' ' + THAI_MONTHS_SHORT[s.getMonth()] + ' - ' + e.getDate() + ' ' + THAI_MONTHS_SHORT[e.getMonth()];
    }

    let selectedYM = getBillingCycleKeyForDate(new Date(), appSettings);

    let editingItemId = null;
    let editItemCategory = '📦 ทั่วไป';
    let deleteTargetId = null;

    const DEFAULT_CATEGORIES = [
      '🍔 อาหาร', '🏪 สะดวกซื้อ', '🚗 เดินทาง',
      '🛒 ช้อปปิ้ง', '💡 บิล', '🎬 บันเทิง',
      '💊 สุขภาพ', '✈️ ท่องเที่ยว', '🙏 ทำบุญ',
      '🏠 ครอบครัว', '📈 ลงทุน', '🔄 โอนตัวเอง', '📦 ทั่วไป'
    ];

    function getAllCategories() {
      const custom = (appSettings && Array.isArray(appSettings.customCategories)) ? appSettings.customCategories : [];
      return DEFAULT_CATEGORIES.concat(custom.filter(c => c && !DEFAULT_CATEGORIES.includes(c)));
    }

    function normalizeCat(c) {
      return (c === '💡 บิล/ค่าใช้จ่าย') ? '💡 บิล' : (c || '📦 ทั่วไป');
    }

    const ALL_CHANNELS = ['💵 เงินสด', '📱 โอนเงิน', '💳 บัตรเครดิต'];

    function openDialogById(id) {
      const dlg = document.getElementById(id);
      if (dlg && typeof dlg.showModal === 'function' && !dlg.open) {
        const inputs = dlg.querySelectorAll('input:not([type="checkbox"]), textarea, select');
        inputs.forEach(el => el.setAttribute('disabled', ''));
        dlg.showModal();
        const heading = dlg.querySelector('.modal-title');
        if (heading) heading.focus({ preventScroll: true });
        requestAnimationFrame(() => {
          inputs.forEach(el => el.removeAttribute('disabled'));
        });
      }
    }

    function closeDialogById(id) {
      const dlg = document.getElementById(id);
      if (dlg && dlg.open) dlg.close();
    }

    function setupDialogLightDismiss() {
      const sModal = document.getElementById('settings-modal');
      if (sModal) {
        sModal.addEventListener('close', () => applyTheme(appSettings.theme === 'light' ? 'light' : 'dark'));
      }
      if ('closedBy' in HTMLDialogElement.prototype) return;
      document.querySelectorAll('dialog.app-dialog').forEach(dialog => {
        dialog.addEventListener('click', (event) => {
          if (event.target !== dialog) return;
          const rect = dialog.getBoundingClientRect();
          const isDialogContent = (
            rect.top <= event.clientY &&
            event.clientY <= rect.top + rect.height &&
            rect.left <= event.clientX &&
            event.clientX <= rect.left + rect.width
          );
          if (isDialogContent) return;
          dialog.close();
        });
      });
    }

    const USE_LIVE_BRIDGE = Boolean(typeof document !== 'undefined' && document.body && document.body.getAttribute('data-live-bridge') === '1');
    let toastTimer = null;

    function showAppToast(msg) {
      if (!msg) return;
      const el = document.getElementById('app-toast');
      if (!el) return;
      el.textContent = msg;
      el.classList.add('show');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.classList.remove('show'); }, 2000);
    }

    window.__syncFromHost = (nextData, nextSettings, toastMsg, actName) => {
      if (Array.isArray(nextData)) appData = nextData;
      if (nextSettings && typeof nextSettings === 'object') {
        appSettings = nextSettings;
        applyTheme(appSettings.theme === 'light' ? 'light' : 'dark');
      }

      if (actName === 'delete_merchant_rule' || actName === 'clear_merchant_rules') {
        const sDlg = document.getElementById('settings-modal');
        if (sDlg && sDlg.open) openSettingsModal('data', false);
      } else if (actName === 'quick_add') {
        const amtEl = document.getElementById('inp-amount');
        const recEl = document.getElementById('inp-receiver');
        const noteEl = document.getElementById('inp-note');
        if (amtEl) amtEl.value = '';
        if (recEl) recEl.value = '';
        if (noteEl) noteEl.value = '';
        updateQuickFxPreview();
        closeDialogById('quick-add-modal');
      } else if (actName !== 'reload_state') {
        closeDialogById('settings-modal');
        closeDialogById('confirm-modal');
        closeDialogById('edit-cat-modal');
        closeDialogById('edit-item-modal');
      }

      render();
      if (toastMsg) showAppToast(toastMsg);
    };

    function callAppAction(act, params) {
      let url = USE_LIVE_BRIDGE
        ? ("scriptable-action://run?t=" + Date.now() + "&action=" + encodeURIComponent(act))
        : ("scriptable:///run?scriptName=" + encodeURIComponent(SCRIPT_NAME) + "&action=" + encodeURIComponent(act));
      if (params) {
        for (let k in params) {
          url += "&" + encodeURIComponent(k) + "=" + encodeURIComponent(params[k]);
        }
      }
      window.location.href = url;
    }

    function initQuickCurrency() {
      const sel = document.getElementById('inp-currency');
      if (!sel) return;
      let savedCur = 'THB';
      try { savedCur = localStorage.getItem('slip_quick_currency') || 'THB'; } catch (e) {}
      if (!QUICK_CURRENCY_META[savedCur]) savedCur = 'THB';
      sel.value = savedCur;
      updateQuickCurrencyUI(savedCur);
    }

    function updateQuickCurrencyUI(cur) {
      const meta = QUICK_CURRENCY_META[cur] || QUICK_CURRENCY_META.THB;
      const lbl = document.getElementById('quick-cur-lbl');
      const amtEl = document.getElementById('inp-amount');
      if (lbl) lbl.textContent = meta.label;
      if (amtEl) amtEl.placeholder = meta.ph;
      updateQuickFxPreview();
    }

    function onQuickCurrencyChange() {
      const sel = document.getElementById('inp-currency');
      const cur = (sel && sel.value) ? sel.value : 'THB';
      try { localStorage.setItem('slip_quick_currency', cur); } catch (e) {}
      updateQuickCurrencyUI(cur);
    }

    function updateQuickFxPreview() {
      const sel = document.getElementById('inp-currency');
      const amtEl = document.getElementById('inp-amount');
      const prevEl = document.getElementById('quick-fx-preview');
      if (!sel || !prevEl) return;
      const cur = sel.value || 'THB';
      if (cur === 'THB') {
        prevEl.style.display = 'none';
        prevEl.textContent = '';
        return;
      }
      const rate = Number(CLIENT_FX_RATES && CLIENT_FX_RATES[cur]) || 0;
      const amt = parseFloat(amtEl ? amtEl.value : '');
      prevEl.style.display = 'inline';
      if (amt > 0 && rate > 0) {
        const thb = Math.max(0.01, Math.round(amt * rate * 100) / 100);
        prevEl.textContent = '≈ ฿' + thb.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      } else if (rate > 0) {
        prevEl.textContent = '1 ' + cur + ' ≈ ฿' + rate;
      } else {
        prevEl.textContent = '';
      }
    }

    function toggleQuickDrawer() {
      const dlg = document.getElementById('quick-add-modal');
      if (dlg && dlg.open) {
        closeDialogById('quick-add-modal');
      } else {
        initQuickCurrency();
        renderQuickDupChips();
        renderTagSuggestions('quick-tag-suggest', 'inp-note');
        openDialogById('quick-add-modal');
        setTimeout(() => {
          const amtEl = document.getElementById('inp-amount');
          if (amtEl) amtEl.focus();
        }, 60);
      }
    }

    function getQuickDupTemplates() {
      const map = new Map();
      const sorted = [...(appData || [])].sort((a, b) => safeDate(b.date).getTime() - safeDate(a.date).getTime());
      for (const r of sorted) {
        const rec = String(r.receiver || '').trim();
        const amt = Number(r.amount || 0);
        if (!rec || !(amt > 0)) continue;
        const key = rec.toLowerCase() + '|' + amt.toFixed(2);
        const cur = map.get(key);
        if (cur) {
          cur.count += 1;
        } else {
          map.set(key, {
            receiver: rec,
            amount: amt,
            category: normalizeCat(r.category),
            channel: (r.bank && r.bank.includes('💳')) ? '💳 บัตรเครดิต' : ((r.bank && r.bank.includes('📱')) ? '📱 โอนเงิน' : '💵 เงินสด'),
            note: String(r.note || '').replace(/\[[A-Z]{3}\s+[^\]]+\]/g, '').trim(),
            count: 1,
            latestMs: safeDate(r.date).getTime()
          });
        }
      }
      return Array.from(map.values())
        .sort((a, b) => (b.count - a.count) || (b.latestMs - a.latestMs))
        .slice(0, 4);
    }

    function renderQuickDupChips() {
      const wrap = document.getElementById('quick-dup-wrap');
      const scroller = document.getElementById('quick-dup-scroll');
      if (!wrap || !scroller) return;
      const tpls = getQuickDupTemplates();
      scroller.innerHTML = '';
      if (!tpls.length) {
        wrap.classList.remove('show');
        return;
      }
      wrap.classList.add('show');
      tpls.forEach(tpl => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'quick-dup-chip';
        const icon = (tpl.category || '📦').split(' ')[0];
        btn.textContent = icon + ' ' + tpl.receiver + ' ฿' + Math.round(tpl.amount).toLocaleString();
        btn.onclick = () => applyQuickDupTemplate(tpl);
        scroller.appendChild(btn);
      });
    }

    function applyQuickDupTemplate(tpl) {
      if (!tpl) return;
      try { localStorage.setItem('sd_used_quick_dup', '1'); } catch (e) {}
      const curSel = document.getElementById('inp-currency');
      if (curSel) {
        curSel.value = 'THB';
        try { localStorage.setItem('slip_quick_currency', 'THB'); } catch (e) {}
        updateQuickCurrencyUI('THB');
      }
      const amtEl = document.getElementById('inp-amount');
      const recEl = document.getElementById('inp-receiver');
      const noteEl = document.getElementById('inp-note');
      if (amtEl) amtEl.value = tpl.amount;
      if (recEl) recEl.value = tpl.receiver || '';
      if (noteEl) noteEl.value = tpl.note || '';
      if (tpl.category) currentCategory = tpl.category;
      if (tpl.channel) currentChannel = tpl.channel;
      initDrawerButtons();
      updateQuickFxPreview();
      renderTagSuggestions('quick-tag-suggest', 'inp-note');
      if (amtEl) amtEl.focus();
    }

    let activeActionTxId = null;

    function openTxActionModal(id) {
      const item = (appData || []).find(x => String(x.id) === String(id));
      if (!item) return;
      activeActionTxId = id;
      const titleEl = document.getElementById('tx-action-title');
      const descEl = document.getElementById('tx-action-desc');
      const d = safeDate(item.date);
      const amtStr = '฿' + Number(item.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if (titleEl) titleEl.textContent = item.receiver || 'จัดการรายการ';
      if (descEl) {
        descEl.textContent = amtStr + ' • ' + d.toLocaleDateString('th-TH') + ' ' + d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) + (item.note ? ' • ' + item.note : '');
      }
      openDialogById('tx-action-modal');
    }

    function runTxAction(act) {
      const id = activeActionTxId;
      closeDialogById('tx-action-modal');
      if (!id) return;
      const item = (appData || []).find(x => String(x.id) === String(id));
      if (!item) return;
      if (act === 'dup') duplicateTx(id);
      else if (act === 'edit') openEditItemModal(id);
      else if (act === 'del') openDeleteModal(id, item.receiver, item.amount);
    }

    function duplicateTx(id) {
      const item = (appData || []).find(x => String(x.id) === String(id));
      if (!item) return;
      const dtEl = document.getElementById('inp-date');
      if (dtEl) dtEl.value = toLocalYMD(new Date());
      initQuickCurrency();
      renderQuickDupChips();
      applyQuickDupTemplate({
        receiver: item.receiver || '',
        amount: Number(item.amount || 0),
        category: normalizeCat(item.category),
        channel: (item.bank && item.bank.includes('💳')) ? '💳 บัตรเครดิต' : ((item.bank && item.bank.includes('📱')) ? '📱 โอนเงิน' : '💵 เงินสด'),
        note: String(item.note || '').replace(/\[[A-Z]{3}\s+[^\]]+\]/g, '').trim()
      });
      openDialogById('quick-add-modal');
    }

    function safeDate(dVal) {
      if (!dVal) return new Date();
      let d = (dVal instanceof Date) ? new Date(dVal.getTime()) : new Date(dVal);
      if (isNaN(d.getTime())) return new Date();
      let yr = d.getFullYear();
      if (yr >= 2400 && yr <= 2700) d.setFullYear(yr - 543);
      else if (yr >= 2060 && yr <= 2099) d.setFullYear(yr - 43);
      return d;
    }

    function toLocalYMD(d) {
      if (!d) return "";
      const dt = safeDate(d);
      if (isNaN(dt.getTime())) return "";
      const yr = dt.getFullYear();
      const mo = String(dt.getMonth() + 1).padStart(2, '0');
      const da = String(dt.getDate()).padStart(2, '0');
      return yr + '-' + mo + '-' + da;
    }

    function getPrevYM(ym) {
      const parts = ym.split('-').map(Number);
      const d = new Date(parts[0], parts[1] - 2, 1);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    }

    function formatYMLabel(ym, full) {
      const parts = ym.split('-').map(Number);
      const mName = full ? THAI_MONTHS_FULL[parts[1] - 1] : THAI_MONTHS_SHORT[parts[1] - 1];
      return mName + ' ' + parts[0];
    }

    function shiftMonth(delta) {
      const parts = selectedYM.split('-').map(Number);
      const nextDate = new Date(parts[0], parts[1] - 1 + delta, 1);
      const nextYM = nextDate.getFullYear() + '-' + String(nextDate.getMonth() + 1).padStart(2, '0');
      if (nextYM > getMaxNavYM()) return;
      selectedYM = nextYM;
      visibleHistoryLimit = 20;
      pendingEntranceAnim = true;
      pendingBarAnim = true;
      render();
    }

    function resetToCurrentMonth() {
      selectedYM = getCurrentCycleYM();
      visibleHistoryLimit = 20;
      pendingEntranceAnim = true;
      pendingBarAnim = true;
      render();
    }

    function toggleHistoryScope() {
      showAllMonthsInList = !showAllMonthsInList;
      visibleHistoryLimit = 20;
      render();
    }

    function getBankBadgeClass(bank) {
      if (!bank) return 'bank-badge b-other';
      if (bank.includes('KBANK')) return 'bank-badge b-kbank';
      if (bank.includes('KTB')) return 'bank-badge b-ktb';
      if (bank.includes('SCB')) return 'bank-badge b-scb';
      if (bank.includes('BBL')) return 'bank-badge b-bbl';
      if (bank.includes('TTB')) return 'bank-badge b-ttb';
      if (bank.includes('BAY')) return 'bank-badge b-bay';
      if (bank.includes('UOB')) return 'bank-badge b-uob';
      if (bank.includes('GSB')) return 'bank-badge b-gsb';
      if (bank.includes('KKP')) return 'bank-badge b-kkp';
      if (bank.includes('CLICX')) return 'bank-badge b-clicx';
      if (bank.includes('💳')) return 'bank-badge b-card';
      if (bank.includes('💵')) return 'bank-badge b-cash';
      return 'bank-badge b-other';
    }

    function switchChartType(type) {
      currentChartType = type;
      document.getElementById('tab-type-exp').className = 'tab-btn' + (type === 'expense' ? ' active' : '');
      document.getElementById('tab-type-inv').className = 'tab-btn invest' + (type === 'invest' ? ' active' : '');
      pendingBarAnim = true;
      renderChart();
    }

    function switchChartMode(mode) {
      currentChartMode = mode;
      document.getElementById('tab-7d').className = 'tab-btn' + (mode === '7d' ? ' active' : '');
      document.getElementById('tab-6m').className = 'tab-btn' + (mode === '6m' ? ' active' : '');
      pendingBarAnim = true;
      renderChart();
    }

    function renderChart() {
      const barsContainer = document.getElementById('chart-bars');
      const titleEl = document.getElementById('chart-title');
      const shouldAnimBars = pendingBarAnim && !(REDUCED_MOTION_MQ && REDUCED_MOTION_MQ.matches);
      pendingBarAnim = false;
      barsContainer.className = 'bars-container' + (shouldAnimBars ? ' animate-bars' : '');
      barsContainer.innerHTML = '';
      const engMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const isInvestMode = (currentChartType === 'invest');
      const investClass = isInvestMode ? ' invest' : '';

      titleEl.className = 'chart-title' + (isInvestMode ? ' invest' : '');
      if (isInvestMode) {
        titleEl.textContent = (currentChartMode === '7d') ? 'ลงทุน 7 วัน' : 'ลงทุน 6 เดือน';
      } else {
        titleEl.textContent = (currentChartMode === '7d') ? 'สถิติใช้จ่าย 7 วัน' : 'ใช้จ่าย 6 เดือน';
      }

      if (currentChartMode === '7d') {
        const days = [];
        if (typeof evaluateRetentionBanner === 'function') evaluateRetentionBanner();
      const now = new Date();

        for (let i = 6; i >= 0; i--) {
          const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
          const ymd = toLocalYMD(d);
          const label = (i === 0) ? 'Today' : (engMonths[d.getMonth()] + ' ' + d.getDate());
          days.push({ dateIso: ymd, label: label, isToday: (i === 0), total: 0 });
        }

        appData.forEach(r => {
          if (r.category === SELF_TRANSFER_CAT) return;
          const isInv = (r.category === INVEST_CAT);
          if (isInvestMode !== isInv) return;
          const rYmd = toLocalYMD(r.date);
          const match = days.find(x => x.dateIso === rYmd);
          if (match) match.total += (r.amount || 0);
        });

        const maxVal = Math.max(...days.map(d => d.total), 100);

        days.forEach((d, idx) => {
          const pct = Math.max((d.total / maxVal) * 100, 4);
          const tipText = d.total > 0 ? (d.total >= 1000 ? (d.total / 1000).toFixed(1) + 'k' : Math.round(d.total)) : '';
          const todayClass = d.isToday ? ' today' : '';
          const delayStyle = shouldAnimBars ? (' animation-delay:' + (idx * 22) + 'ms;') : '';

          const col = document.createElement('div');
          col.className = 'bar-col';
          col.innerHTML = '<div class="bar-val-tip">' + tipText + '</div>' +
                          '<div class="bar-stick' + investClass + todayClass + '" style="height:' + pct + '%;' + delayStyle + '"></div>' +
                          '<div class="bar-label">' + d.label + '</div>';
          barsContainer.appendChild(col);
        });
      } else {
        const months = [];
        if (typeof evaluateRetentionBanner === 'function') evaluateRetentionBanner();
      const now = new Date();

        for (let i = 5; i >= 0; i--) {
          const mDate = new Date(now.getFullYear(), now.getMonth() - i, 1);
          const y = mDate.getFullYear();
          const m = String(mDate.getMonth() + 1).padStart(2, '0');
          const ymStr = y + '-' + m;
          months.push({
            monthIso: ymStr,
            label: engMonths[mDate.getMonth()],
            isSelected: (ymStr === selectedYM),
            total: 0
          });
        }

        appData.forEach(r => {
          if (r.category === SELF_TRANSFER_CAT) return;
          const isInv = (r.category === INVEST_CAT);
          if (isInvestMode !== isInv) return;
          const rYmd = toLocalYMD(r.date);
          const rMonth = rYmd.substring(0, 7);
          const match = months.find(m => m.monthIso === rMonth);
          if (match) match.total += (r.amount || 0);
        });

        const maxVal = Math.max(...months.map(m => m.total), 500);

        months.forEach((m, idx) => {
          const pct = Math.max((m.total / maxVal) * 100, 4);
          const tipText = m.total > 0 ? (m.total >= 1000 ? (m.total / 1000).toFixed(1) + 'k' : Math.round(m.total)) : '';
          const curClass = m.isSelected ? ' today' : '';
          const delayStyle = shouldAnimBars ? (' animation-delay:' + (idx * 26) + 'ms;') : '';

          const col = document.createElement('div');
          col.className = 'bar-col';
          col.onclick = () => {
            selectedYM = m.monthIso;
            visibleHistoryLimit = 20;
            pendingEntranceAnim = true;
            pendingBarAnim = true;
            render();
          };
          col.innerHTML = '<div class="bar-val-tip">' + tipText + '</div>' +
                          '<div class="bar-stick' + investClass + curClass + '" style="height:' + pct + '%;' + delayStyle + '"></div>' +
                          '<div class="bar-label">' + m.label + '</div>';
          barsContainer.appendChild(col);
        });
      }
    }

    function animateMoneyValue(el, targetVal, animate) {
      const target = Math.max(0, Number(targetVal) || 0);
      const formatMoney = (v) => '฿' + v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const reduced = REDUCED_MOTION_MQ && REDUCED_MOTION_MQ.matches;
      if (!animate || reduced || target <= 0) {
        if (el._animRaf) { cancelAnimationFrame(el._animRaf); el._animRaf = 0; }
        el.textContent = formatMoney(target);
        return;
      }
      if (el._animRaf) cancelAnimationFrame(el._animRaf);
      const duration = 360;
      const startTs = performance.now();
      const step = (nowTs) => {
        const t = Math.min(1, (nowTs - startTs) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        el.textContent = formatMoney(target * eased);
        if (t < 1) {
          el._animRaf = requestAnimationFrame(step);
        } else {
          el._animRaf = 0;
          el.textContent = formatMoney(target);
        }
      };
      el._animRaf = requestAnimationFrame(step);
    }

    function normalizeRecurringKey(name) {
      const s = String(name || '').toLowerCase().trim()
        .replace(/[^a-z0-9ก-๙]+/gi, ' ')
        .trim();
      if (!s || s === 'ไม่ทราบชื่อ' || s === 'ไม่ทราบชื่อผู้รับ' || s === 'ค่าใช้จ่ายทั่วไป') return '';
      return s;
    }

    function buildRecurringChecker(records) {
      const byMerchant = Object.create(null);
      records.forEach(r => {
        const key = normalizeRecurringKey(r.receiver);
        const amt = Number(r.amount) || 0;
        if (!key || amt <= 0) return;
        const ym = toLocalYMD(r.date).substring(0, 7);
        if (!byMerchant[key]) byMerchant[key] = [];
        byMerchant[key].push({ ym: ym, amt: amt });
      });
      return function isRecurring(r) {
        const key = normalizeRecurringKey(r.receiver);
        const amt = Number(r.amount) || 0;
        if (!key || amt <= 0) return false;
        const entries = byMerchant[key];
        if (!entries || entries.length < 2) return false;
        const ym = toLocalYMD(r.date).substring(0, 7);
        for (let i = 0; i < entries.length; i++) {
          const other = entries[i];
          if (other.ym === ym) continue;
          const maxAmt = Math.max(amt, other.amt);
          if (Math.abs(amt - other.amt) <= maxAmt * 0.10) return true;
        }
        return false;
      };
    }

    function renderBudgetCard(selectedMonthTotal, isCurrentMonth, animateSlide, coachInfo) {
      const card = document.getElementById('budget-card');
      const budget = Number(appSettings.monthlyBudget) || 0;
      card.innerHTML = '';

      const appendCoachStrip = () => {
        if (!coachInfo || !isCurrentMonth) return;
        const quote = buildSmartPaydayQuote(coachInfo, coachSeedVal);
        if (!quote || !quote.head) return;
        const strip = document.createElement('div');
        strip.className = 'coach-strip privacy-num';
        const hEl = document.createElement('div');
        hEl.className = 'coach-head';
        hEl.textContent = quote.head;
        strip.appendChild(hEl);
        if (quote.sub) {
          const sEl = document.createElement('div');
          sEl.className = 'coach-sub';
          sEl.textContent = quote.sub;
          strip.appendChild(sEl);
        }
        card.appendChild(strip);
      };

      if (budget <= 0) {
        const prompt = document.createElement('div');
        prompt.className = 'budget-empty-prompt';
        prompt.innerHTML = '<span>🎯 ตั้งเป้างบรายเดือน & คำนวณงบใช้ได้ต่อวัน</span><span style="color:#38BDF8;">ตั้งค่า ▸</span>';
        card.appendChild(prompt);
        appendCoachStrip();
        return;
      }

      const isOverBudget = selectedMonthTotal > budget;
      const rawPct = (selectedMonthTotal / budget) * 100;
      const pct = isOverBudget ? Math.round(rawPct) : (selectedMonthTotal === budget ? 100 : Math.min(99, Math.round(rawPct)));
      const barWidth = Math.min(100, Math.max(2, pct));
      let color = '#10B981';
      if (isOverBudget) color = '#EF4444';
      else if (pct >= 75) color = '#F59E0B';

      let rightInfo = '';
      if (isOverBudget) {
        rightInfo = '⚠️ เกินงบ ฿' + Math.round(selectedMonthTotal - budget).toLocaleString();
      } else if (isCurrentMonth) {
        if (typeof evaluateRetentionBanner === 'function') evaluateRetentionBanner();
        const now = new Date();
        const cycleInfo = getBillingCycleForKey(selectedYM, appSettings);
        const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const remDays = Math.max(1, Math.round((cycleInfo.end.getTime() - todayMidnight.getTime()) / 86400000) + 1);
        const dailySafe = Math.max(0, Math.floor((budget - selectedMonthTotal) / remDays));
        rightInfo = 'เหลือใช้วันละ ฿' + dailySafe.toLocaleString();
      } else {
        rightInfo = 'ต่ำกว่างบ ฿' + Math.round(budget - selectedMonthTotal).toLocaleString();
      }

      const top = document.createElement('div');
      top.className = 'budget-top';

      const lbl = document.createElement('span');
      lbl.className = 'budget-lbl privacy-num';
      lbl.textContent = '🎯 งบ ฿' + Math.round(budget).toLocaleString() + ' (ใช้ไป ' + pct + '%)';

      const safeEl = document.createElement('span');
      safeEl.className = 'budget-safe privacy-num';
      safeEl.style.color = color;
      safeEl.textContent = rightInfo;

      top.appendChild(lbl);
      top.appendChild(safeEl);

      const track = document.createElement('div');
      track.className = 'budget-track';
      const fill = document.createElement('div');
      const fillClasses = ['budget-fill'];
      if (animateSlide) fillClasses.push('animate-slide');
      if (pct >= 75) fillClasses.push('warn-shimmer');
      if (isOverBudget) fillClasses.push('over-pulse');
      fill.className = fillClasses.join(' ');
      fill.style.width = barWidth + '%';
      fill.style.background = color;
      track.appendChild(fill);

      card.appendChild(top);
      card.appendChild(track);
      appendCoachStrip();
    }

    function render() {
      if (typeof evaluateRetentionBanner === 'function') evaluateRetentionBanner();
      const now = new Date();
      const shouldAnimateEntrance = pendingEntranceAnim && !(REDUCED_MOTION_MQ && REDUCED_MOTION_MQ.matches);
      pendingEntranceAnim = false;
      const todayStr = toLocalYMD(now);
      const realCycleYM = getCurrentCycleYM();
      const isCurrentMonth = (selectedYM === realCycleYM);
      const maxNavYM = getMaxNavYM();
      const prevYM = getPrevYM(selectedYM);
      const rangeTxt = formatCycleRangeShort(selectedYM);

      document.getElementById('selected-month-label').textContent = '📅 ' + formatYMLabel(selectedYM, !rangeTxt) + (rangeTxt ? ' (' + rangeTxt + ')' : '');
      document.getElementById('btn-next-month').disabled = (selectedYM >= maxNavYM);
      document.getElementById('btn-jump-current').style.display = isCurrentMonth ? 'none' : 'inline-block';

      let todayTotal = 0;
      let selectedMonthTotal = 0;
      let selectedMonthCount = 0;
      let selectedMonthInvest = 0;
      let prevMonthTotal = 0;
      const catTotals = {};
      const bankTotals = {};
      const bankCounts = {};
      const merchantTotals = {};
      const merchantCounts = {};

      appData.sort((a, b) => safeDate(b.date).getTime() - safeDate(a.date).getTime());

      appData.forEach(r => {
        const dStr = toLocalYMD(r.date);
        const mStr = getBillingCycleKeyForDate(r.date, appSettings);
        const cat = normalizeCat(r.category);

        if (cat === INVEST_CAT) {
          if (mStr === selectedYM) selectedMonthInvest += r.amount;
          return;
        }
        if (cat === SELF_TRANSFER_CAT) {
          return;
        }

        if (dStr === todayStr) todayTotal += r.amount;
        if (mStr === prevYM) prevMonthTotal += r.amount;
        if (mStr === selectedYM) {
          selectedMonthTotal += r.amount;
          selectedMonthCount += 1;
          catTotals[cat] = (catTotals[cat] || 0) + r.amount;

          const bankKey = r.bank || (r.channel === 'cash' ? 'CASH' : 'OTHER');
          bankTotals[bankKey] = (bankTotals[bankKey] || 0) + r.amount;
          bankCounts[bankKey] = (bankCounts[bankKey] || 0) + 1;

          const merchKey = (r.receiver || 'ค่าใช้จ่ายทั่วไป').trim();
          merchantTotals[merchKey] = (merchantTotals[merchKey] || 0) + r.amount;
          merchantCounts[merchKey] = (merchantCounts[merchKey] || 0) + 1;
        }
      });

      // Summary Cards
      const leftTitle = document.getElementById('left-card-title');
      const leftVal = document.getElementById('sum-today');
      const leftSub = document.getElementById('left-card-sub');
      const rightTitle = document.getElementById('right-card-title');
      const rightVal = document.getElementById('sum-month');
      const rightSub = document.getElementById('right-card-sub');

      if (isCurrentMonth) {
        leftTitle.textContent = 'ใช้วันนี้';
        animateMoneyValue(leftVal, todayTotal, shouldAnimateEntrance);
        leftSub.textContent = selectedMonthCount + ' รายการในเดือนนี้';
        rightTitle.textContent = 'ใช้เดือนนี้';
      } else {
        const cycleInfo = getBillingCycleForKey(selectedYM, appSettings);
        const daysInSelMonth = cycleInfo.days;
        const avgPerDay = selectedMonthTotal / daysInSelMonth;
        leftTitle.textContent = 'เฉลี่ยต่อวัน (' + formatYMLabel(selectedYM, false) + ')';
        animateMoneyValue(leftVal, avgPerDay, shouldAnimateEntrance);
        leftSub.textContent = 'รวม ' + selectedMonthCount + ' รายการ';
        rightTitle.textContent = 'ยอดรวม ' + formatYMLabel(selectedYM, false);
      }

      animateMoneyValue(rightVal, selectedMonthTotal, shouldAnimateEntrance);

      if (prevMonthTotal > 0) {
        const diffPct = Math.round(((selectedMonthTotal - prevMonthTotal) / prevMonthTotal) * 100);
        const prevLabel = formatYMLabel(prevYM, false);
        if (diffPct > 0) {
          rightSub.className = 'card-sub mom-up';
          rightSub.textContent = '▲ +' + diffPct + '% เทียบ ' + prevLabel;
        } else if (diffPct < 0) {
          rightSub.className = 'card-sub mom-down';
          rightSub.textContent = '▼ ' + diffPct + '% เทียบ ' + prevLabel;
        } else {
          rightSub.className = 'card-sub';
          rightSub.textContent = 'เท่ากับ ' + prevLabel;
        }
      } else {
        rightSub.className = 'card-sub';
        rightSub.textContent = 'แตะเพื่อตั้งงบรายเดือน';
      }

      const insightsData = computeInsightsMetrics(appData, selectedYM, appSettings);
      const topCatKey = Object.keys(catTotals).sort((a, b) => catTotals[b] - catTotals[a])[0] || 'รายการทั่วไป';
      const todayMid = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const remDaysCycle = Math.max(1, Math.round((insightsData.cycle.end.getTime() - todayMid.getTime()) / 86400000) + 1);
      renderBudgetCard(selectedMonthTotal, isCurrentMonth, shouldAnimateEntrance, {
        budget: Number(appSettings.monthlyBudget) || 0,
        total: selectedMonthTotal,
        remDays: remDaysCycle,
        cycleDays: insightsData.cycle.days,
        todayTotal: todayTotal,
        hourNow: now.getHours(),
        topCat: topCatKey,
        noSpendDays: insightsData.noSpendDays
      });
      renderInsightsBox(insightsData);
      renderTagSummaryBox();
      updateBadgesHud(insightsData);

      // Breakdown Box (Category / Bank & Card / Top Merchants)
      const ymShort = formatYMLabel(selectedYM, false);
      document.getElementById('cat-box-title').textContent = 'สรุปยอด • ' + ymShort;
      const catContainer = document.getElementById('cat-breakdown-list');
      const previewEl = document.getElementById('cat-collapsed-preview');
      catContainer.innerHTML = '';

      const activeMap = breakdownTab === 'bank' ? bankTotals : (breakdownTab === 'merchant' ? merchantTotals : catTotals);
      const sortedKeys = Object.keys(activeMap).sort((a, b) => activeMap[b] - activeMap[a]);
      const shouldAnimCatBars = !isBreakdownCollapsed && (shouldAnimateEntrance || pendingCatBarAnim) && !(REDUCED_MOTION_MQ && REDUCED_MOTION_MQ.matches);
      pendingCatBarAnim = false;

      if (previewEl) {
        previewEl.innerHTML = '';
        if (sortedKeys.length > 0) {
          const topKey = sortedKeys[0];
          const topAmt = activeMap[topKey];
          const topPct = Math.round((topAmt / (selectedMonthTotal || 1)) * 100);
          let topLabel = topKey;
          if (breakdownTab === 'bank') {
            if (topKey === 'CASH') topLabel = '💵 เงินสด';
            else if (topKey === 'OTHER') topLabel = '📦 อื่นๆ';
            else if (!/^[\u{1F300}-\u{1FAFF}]/u.test(topKey)) topLabel = '🏦 ' + topKey;
          }
          const leftPrev = document.createElement('span');
          leftPrev.textContent = 'อันดับ 1: ' + topLabel;
          const rightPrev = document.createElement('strong');
          rightPrev.textContent = '฿' + Math.round(topAmt).toLocaleString() + ' (' + topPct + '%)';
          previewEl.appendChild(leftPrev);
          previewEl.appendChild(rightPrev);
          previewEl.classList.add('has-data');
        } else {
          previewEl.classList.remove('has-data');
        }
      }

      if (sortedKeys.length === 0) {
        const emp = document.createElement('div');
        emp.style.fontSize = '10px';
        emp.style.color = '#64748B';
        emp.textContent = selectedMonthInvest > 0
          ? 'ยังไม่มีรายจ่ายทั่วไปในเดือน ' + formatYMLabel(selectedYM, true)
          : 'ไม่มีรายการบันทึกในเดือน ' + formatYMLabel(selectedYM, true);
        catContainer.appendChild(emp);
      } else {
        const displayKeys = showAllCategories ? sortedKeys : sortedKeys.slice(0, 5);
        displayKeys.forEach((key, idx) => {
          const amt = activeMap[key];
          const pct = Math.round((amt / (selectedMonthTotal || 1)) * 100);
          const row = document.createElement('div');
          row.className = 'cat-row' + (breakdownTab === 'bank' ? (' clickable' + (activeBankFilter === key ? ' is-active-bank' : '')) : '');
          if (breakdownTab === 'bank') {
            row.onclick = () => {
              activeBankFilter = (activeBankFilter === key) ? '' : key;
              visibleHistoryLimit = 20;
              render();
            };
          }

          const nameDiv = document.createElement('div');
          nameDiv.className = 'cat-name';
          if (breakdownTab === 'merchant') {
            const cnt = merchantCounts[key] || 1;
            nameDiv.textContent = (idx + 1) + '. ' + key + (cnt > 1 ? ' (' + cnt + ')' : '');
          } else if (breakdownTab === 'bank') {
            const bCnt = bankCounts[key] || 0;
            const cntSuffix = bCnt > 0 ? ' (' + bCnt + ')' : '';
            if (key === 'CASH') {
              nameDiv.textContent = '💵 เงินสด' + cntSuffix;
            } else if (key === 'OTHER') {
              nameDiv.textContent = '📦 อื่นๆ' + cntSuffix;
            } else if (/^[\u{1F300}-\u{1FAFF}]/u.test(key)) {
              nameDiv.textContent = key + cntSuffix;
            } else {
              nameDiv.textContent = '🏦 ' + key + cntSuffix;
            }
          } else {
            nameDiv.textContent = key;
          }

          const barWrap = document.createElement('div');
          barWrap.className = 'cat-bar-wrap';
          const barInner = document.createElement('div');
          barInner.className = 'cat-bar-inner' + (shouldAnimCatBars ? ' animate-bar' : '');
          if (shouldAnimCatBars) barInner.style.animationDelay = (idx * 25) + 'ms';
          barInner.style.width = pct + '%';
          barWrap.appendChild(barInner);

          const amtDiv = document.createElement('div');
          amtDiv.className = 'cat-amt';
          amtDiv.textContent = '฿' + Math.round(amt).toLocaleString() + ' (' + pct + '%)';

          row.appendChild(nameDiv);
          row.appendChild(barWrap);
          row.appendChild(amtDiv);
          catContainer.appendChild(row);
        });

        if (sortedKeys.length > 5) {
          const unitLbl = breakdownTab === 'bank' ? 'ช่องทาง' : (breakdownTab === 'merchant' ? 'ร้าน' : 'หมวด');
          const toggleCatBtn = document.createElement('button');
          toggleCatBtn.type = 'button';
          toggleCatBtn.className = 'cat-toggle-btn';
          toggleCatBtn.textContent = showAllCategories
            ? 'ย่อรายการ ▲'
            : 'ดูเพิ่มเติมอีก ' + (sortedKeys.length - 5) + ' ' + unitLbl + ' (ทั้งหมด ' + sortedKeys.length + ') ▾';
          toggleCatBtn.onclick = () => {
            showAllCategories = !showAllCategories;
            render();
          };
          catContainer.appendChild(toggleCatBtn);
        }
      }

      if (selectedMonthInvest > 0) {
        const invRow = document.createElement('div');
        invRow.className = 'cat-invest-summary';
        const invLeft = document.createElement('span');
        invLeft.textContent = '📈 ยอดลงทุนแยกต่างหาก (ไม่คิดรวมรายจ่าย)';
        const invRight = document.createElement('span');
        invRight.textContent = '฿' + Math.round(selectedMonthInvest).toLocaleString();
        invRow.appendChild(invLeft);
        invRow.appendChild(invRight);
        catContainer.appendChild(invRow);
      }

      // #Hashtag Bar & Summary
      const hashtagBar = document.getElementById('hashtag-bar');
      const hashtagSumBox = document.getElementById('hashtag-summary');
      const tagSet = new Set();
      (appData || []).forEach(r => {
        const matches = String(r.note || '').match(/#[A-Za-z0-9ก-๙_]+/g);
        if (matches) matches.forEach(t => tagSet.add(t));
      });
      if (hashtagBar) {
        hashtagBar.innerHTML = '';
        if (tagSet.size > 0) {
          hashtagBar.classList.add('show');
          Array.from(tagSet).sort().forEach(tag => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'hashtag-chip' + (activeHashtag.toLowerCase() === tag.toLowerCase() ? ' active' : '');
            btn.textContent = tag;
            btn.onclick = () => toggleHashtagFilter(tag);
            hashtagBar.appendChild(btn);
          });
        } else {
          hashtagBar.classList.remove('show');
        }
      }

      // Scope button UI
      const scopeBtn = document.getElementById('btn-scope-toggle');
      const hasDateRange = Boolean(filterDateFrom || filterDateTo);
      const effectiveAllMonths = showAllMonthsInList || Boolean(searchQuery) || Boolean(activeHashtag && hashtagAllMonths) || hasDateRange;
      scopeBtn.className = 'btn-scope' + (effectiveAllMonths ? ' all' : '');
      scopeBtn.textContent = effectiveAllMonths ? '🌐 ทุกเดือน' : ('📅 ' + formatYMLabel(selectedYM, false));

      // Filter & Search List
      const container = document.getElementById('tx-container');
      container.innerHTML = '';

      const filtered = appData.filter(r => {
        if (!effectiveAllMonths) {
          const rYM = getBillingCycleKeyForDate(r.date, appSettings);
          if (rYM !== selectedYM) return false;
        }

        if (hasDateRange) {
          const rYmd = toLocalYMD(safeDate(r.date));
          if (filterDateFrom && rYmd < filterDateFrom) return false;
          if (filterDateTo && rYmd > filterDateTo) return false;
        }

        if (activeHashtag) {
          const noteLower = String(r.note || '').toLowerCase();
          if (!noteLower.includes(activeHashtag.toLowerCase())) return false;
        }

        if (activeBankFilter) {
          const bKey = r.bank || (r.channel === 'cash' ? 'CASH' : 'OTHER');
          if (bKey !== activeBankFilter) return false;
        }

        if (!matchesQuickFilter(r, activeQuickFilter)) return false;

        const matchSearch = !searchQuery ||
          (r.receiver && r.receiver.toLowerCase().includes(searchQuery)) ||
          (r.rawReceiver && r.rawReceiver.toLowerCase().includes(searchQuery)) ||
          (r.note && r.note.toLowerCase().includes(searchQuery)) ||
          (r.bank && r.bank.toLowerCase().includes(searchQuery)) ||
          String(r.amount).includes(searchQuery);

        let matchFilter = true;
        if (activeFilter !== 'ALL') {
          const isCard = (r.channel === 'card') || (r.bank && r.bank.includes('💳'));
          const isCash = (r.bank && r.bank.includes('💵'));
          if (activeFilter === 'CARD') matchFilter = isCard;
          else if (activeFilter === 'CASH') matchFilter = isCash;
          else if (activeFilter === 'SLIP') matchFilter = (!isCard && !isCash);
          else matchFilter = (normalizeCat(r.category) === activeFilter);
        }

        return matchSearch && matchFilter;
      });

      if (hashtagSumBox) {
        if (activeHashtag) {
          const tagTotal = filtered.reduce((acc, r) => acc + Number(r.amount || 0), 0);
          const tagText = document.getElementById('hashtag-summary-text');
          const tagScopeBtn = document.getElementById('btn-tag-scope');
          if (tagText) {
            tagText.textContent = '🏷️ ' + activeHashtag + ': ฿' + Math.round(tagTotal).toLocaleString() + ' (' + filtered.length + ' รายการ)';
          }
          if (tagScopeBtn) {
            tagScopeBtn.textContent = hashtagAllMonths ? '🌐 ทุกเดือน' : '📅 เดือนนี้';
          }
          hashtagSumBox.classList.add('show');
        } else {
          hashtagSumBox.classList.remove('show');
        }
      }

      lastFilteredList = filtered;
      const expBtn = document.getElementById('btn-export-filtered');
      if (expBtn) expBtn.disabled = (filtered.length === 0);

      if (filtered.length === 0) {
        container.innerHTML = '<div class="empty">ไม่พบรายการที่ตรงกับเงื่อนไข</div>';
      } else {
        const isRecurringTx = buildRecurringChecker(appData);
        const nowMs = now.getTime();
        const displayList = filtered.slice(0, visibleHistoryLimit);
        displayList.forEach((r, idx) => {
          const d = safeDate(r.date);
          const timeStr = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
          const ageMs = nowMs - d.getTime();
          const isNewTx = ageMs >= 0 && ageMs <= 15 * 60 * 1000;
          const isRecTx = isRecurringTx(r);

          const itemEl = document.createElement('div');
          const itemClasses = ['tx-item'];
          if (shouldAnimateEntrance && idx < 8) {
            itemClasses.push('stagger-in');
            itemEl.style.animationDelay = (idx * 25) + 'ms';
          }
          if (isNewTx) itemClasses.push('is-new');
          itemEl.className = itemClasses.join(' ');
          itemEl.style.cursor = 'pointer';
          itemEl.onclick = () => openTxActionModal(r.id);

          const leftGroup = document.createElement('div');
          leftGroup.className = 'tx-left-group';

          const badgeCol = document.createElement('div');
          badgeCol.className = 'tx-badge-col';

          const badgeEl = document.createElement('div');
          badgeEl.className = getBankBadgeClass(r.bank);
          badgeEl.textContent = r.bank || 'TX';

          const catPill = document.createElement('button');
          catPill.type = 'button';
          catPill.className = 'cat-pill';
          const normCat = normalizeCat(r.category);
          catPill.textContent = normCat + ' ▾';
          catPill.onclick = (ev) => {
            ev.stopPropagation();
            openEditCatModal(r.id, r.receiver, normCat);
          };

          badgeCol.appendChild(badgeEl);
          badgeCol.appendChild(catPill);

          const mainCol = document.createElement('div');
          mainCol.className = 'tx-main-col';

          const nameEl = document.createElement('div');
          nameEl.className = 'tx-name';
          nameEl.textContent = r.receiver || 'ไม่ทราบชื่อ';

          const metaRow = document.createElement('div');
          metaRow.className = 'tx-meta-row';

          const timeEl = document.createElement('span');
          timeEl.className = 'tx-time';
          timeEl.textContent = d.toLocaleDateString('th-TH') + ' ' + timeStr;
          metaRow.appendChild(timeEl);

          if (isNewTx) {
            const newBadge = document.createElement('span');
            newBadge.className = 'tx-badge-new';
            newBadge.textContent = '✨ ใหม่';
            metaRow.appendChild(newBadge);
          }
          if (isRecTx) {
            const recBadge = document.createElement('span');
            recBadge.className = 'tx-badge-rec';
            recBadge.textContent = '🔁 ประจำ';
            metaRow.appendChild(recBadge);
          }

          mainCol.appendChild(nameEl);
          mainCol.appendChild(metaRow);

          if (r.note) {
            const noteEl = document.createElement('div');
            noteEl.className = 'tx-note';
            const parts = String(r.note).split(/(#[A-Za-z0-9ก-๙_]+)/g);
            noteEl.appendChild(document.createTextNode('📝 '));
            parts.forEach(part => {
              if (!part) return;
              if (/^#[A-Za-z0-9ก-๙_]+$/.test(part)) {
                const tagBtn = document.createElement('button');
                tagBtn.type = 'button';
                tagBtn.className = 'tx-tag-pill';
                tagBtn.textContent = part;
                tagBtn.onclick = (ev) => {
                  ev.stopPropagation();
                  toggleHashtagFilter(part);
                };
                noteEl.appendChild(tagBtn);
              } else {
                noteEl.appendChild(document.createTextNode(part));
              }
            });
            mainCol.appendChild(noteEl);
          }

          leftGroup.appendChild(badgeCol);
          leftGroup.appendChild(mainCol);

          const rightCol = document.createElement('div');
          rightCol.className = 'tx-right-col';

          const isInvestItem = (r.category === INVEST_CAT);
          const isSelfItem = (r.category === SELF_TRANSFER_CAT);
          const amtEl = document.createElement('div');
          amtEl.className = 'tx-amount privacy-num' + (isInvestItem ? ' invest' : '');
          if (isSelfItem) amtEl.style.color = '#38BDF8';
          amtEl.textContent = ((isInvestItem || isSelfItem) ? '฿' : '-฿') + Number(r.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'btn-more';
          moreBtn.setAttribute('aria-label', 'จัดการรายการ');
          moreBtn.textContent = '⋯';
          moreBtn.onclick = (ev) => {
            ev.stopPropagation();
            openTxActionModal(r.id);
          };

          rightCol.appendChild(amtEl);
          rightCol.appendChild(moreBtn);

          itemEl.appendChild(leftGroup);
          itemEl.appendChild(rightCol);
          container.appendChild(itemEl);
        });

        if (filtered.length > visibleHistoryLimit) {
          const remaining = filtered.length - visibleHistoryLimit;
          const step = Math.min(20, remaining);
          const moreWrap = document.createElement('div');
          moreWrap.className = 'btn-load-more-wrap';
          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'btn-load-more';
          moreBtn.textContent = 'ดูเพิ่มเติมอีก ' + step + ' รายการ ▾';
          moreBtn.onclick = () => {
            visibleHistoryLimit += 20;
            render();
          };
          moreWrap.appendChild(moreBtn);
          container.appendChild(moreWrap);
        }

        const footerNote = document.createElement('div');
        footerNote.className = 'tx-footer-note';
        footerNote.textContent = 'แสดง ' + displayList.length + ' รายการ' + (filtered.length > displayList.length ? ' (จากทั้งหมด ' + filtered.length + ' รายการ)' : ' (ครบทั้งหมดแล้ว)');
        container.appendChild(footerNote);
      }

      document.getElementById('header-count').textContent = filtered.length;
      renderChart();
    }

    function handleSearch() {
      searchQuery = document.getElementById('search-box').value.toLowerCase().trim();
      visibleHistoryLimit = 20;
      render();
    }

    function setFilter(cat, el) {
      activeFilter = cat;
      visibleHistoryLimit = 20;
      document.querySelectorAll('.chip').forEach(c => c.className = 'chip');
      el.className = 'chip active';
      render();
    }

    function openDeleteModal(id, receiver, amount) {
      deleteTargetId = id;
      document.getElementById('m-title').textContent = 'ยืนยันการลบรายการ';
      document.getElementById('m-desc').textContent = (receiver || 'รายการนี้') + ' (-฿' + Number(amount).toFixed(2) + ')';
      openDialogById('confirm-modal');
    }

    function confirmAction() {
      if (deleteTargetId) {
        callAppAction("delete", { id: deleteTargetId });
      }
      closeDialogById('confirm-modal');
    }

    function openEditCatModal(id, receiver, currentCat) {
      document.getElementById('edit-cat-desc').textContent = (receiver || 'รายการนี้');
      const grid = document.getElementById('edit-cat-grid');
      grid.innerHTML = '';

      getAllCategories().forEach(cat => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cat-btn' + (cat === currentCat ? ' active' : '');
        btn.textContent = cat;
        btn.onclick = () => {
          callAppAction("update_category", { id: id, category: cat });
        };
        grid.appendChild(btn);
      });

      openDialogById('edit-cat-modal');
    }

    function applyBreakdownCollapseUi() {
      const box = document.getElementById('cat-box');
      const btn = document.getElementById('btn-cat-collapse');
      if (box) box.classList.toggle('is-collapsed', isBreakdownCollapsed);
      if (btn) btn.setAttribute('aria-expanded', isBreakdownCollapsed ? 'false' : 'true');
    }

    function toggleBreakdownCollapse() {
      isBreakdownCollapsed = !isBreakdownCollapsed;
      try { localStorage.setItem(CAT_COLLAPSE_STORAGE_KEY, isBreakdownCollapsed ? '1' : '0'); } catch (e) {}
      applyBreakdownCollapseUi();
      if (!isBreakdownCollapsed && !(REDUCED_MOTION_MQ && REDUCED_MOTION_MQ.matches)) {
        const bars = document.querySelectorAll('#cat-breakdown-list .cat-bar-inner');
        bars.forEach((bar, idx) => {
          bar.classList.remove('animate-bar');
          void bar.offsetWidth;
          bar.style.animationDelay = (idx * 25) + 'ms';
          bar.classList.add('animate-bar');
        });
      }
    }

    function initBreakdownCollapse() {
      try { isBreakdownCollapsed = localStorage.getItem(CAT_COLLAPSE_STORAGE_KEY) === '1'; } catch (e) { isBreakdownCollapsed = false; }
      applyBreakdownCollapseUi();
    }

    function switchBreakdownTab(tab) {
      breakdownTab = (tab === 'bank' || tab === 'merchant') ? tab : 'category';
      showAllCategories = false;
      pendingCatBarAnim = true;
      if (isBreakdownCollapsed) {
        isBreakdownCollapsed = false;
        try { localStorage.setItem(CAT_COLLAPSE_STORAGE_KEY, '0'); } catch (e) {}
        applyBreakdownCollapseUi();
      }
      const map = { category: 'tab-bd-cat', bank: 'tab-bd-bank', merchant: 'tab-bd-merchant' };
      Object.keys(map).forEach(k => {
        const el = document.getElementById(map[k]);
        if (el) el.className = 'tab-btn' + (breakdownTab === k ? ' active' : '');
      });
      render();
    }

    function openEditItemModal(id) {
      const item = appData.find(x => x.id === id);
      if (!item) return;

      editingItemId = id;
      editItemCategory = item.category || '📦 ทั่วไป';

      const inpAmt = document.getElementById('edit-inp-amount');
      inpAmt.style.border = '1px solid #2B303E';
      inpAmt.value = item.amount;
      document.getElementById('edit-inp-date').value = toLocalYMD(item.date);
      const itemDt = safeDate(item.date);
      const hh = String(itemDt.getHours()).padStart(2, '0');
      const mm = String(itemDt.getMinutes()).padStart(2, '0');
      document.getElementById('edit-inp-time').value = hh + ':' + mm;
      document.getElementById('edit-inp-receiver').value = item.receiver || '';
      document.getElementById('edit-inp-note').value = item.note || '';
      const splitPanel = document.getElementById('split-bill-panel');
      if (splitPanel) splitPanel.classList.remove('show');
      const instPanel = document.getElementById('installment-panel');
      if (instPanel) instPanel.classList.remove('show');
      installmentMonths = 3;
      splitPeopleCount = 2;
      splitAppliedToEdit = false;
      splitOriginalTotal = Number(item.amount) || 0;
      updateSplitPreview();
      updateInstallmentPreview();
      renderTagSuggestions('edit-tag-suggest', 'edit-inp-note');

      const grid = document.getElementById('edit-item-cat-grid');
      grid.innerHTML = '';

      getAllCategories().forEach(cat => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cat-btn' + (cat === editItemCategory ? ' active' : '');
        btn.textContent = cat;
        btn.onclick = () => {
          editItemCategory = cat;
          grid.querySelectorAll('.cat-btn').forEach(b => b.className = 'cat-btn');
          btn.className = 'cat-btn active';
        };
        grid.appendChild(btn);
      });

      openDialogById('edit-item-modal');
    }

    function saveEditItem() {
      const inpAmt = document.getElementById('edit-inp-amount');
      const amt = parseFloat(inpAmt.value);
      const rec = document.getElementById('edit-inp-receiver').value.trim();
      const note = document.getElementById('edit-inp-note').value.trim();
      const dt = document.getElementById('edit-inp-date').value;
      const tm = document.getElementById('edit-inp-time').value;

      if (isNaN(amt) || amt <= 0) {
        inpAmt.style.border = '1px solid #EF4444';
        inpAmt.focus();
        return;
      }

      callAppAction("edit_item", {
        id: editingItemId,
        amount: amt,
        receiver: rec || 'ค่าใช้จ่ายทั่วไป',
        category: editItemCategory,
        note: note,
        date: dt,
        time: tm
      });
    }

    let maskPromptPayDigits = true;
    const SHARE_APP_URL = 'https://go.kohi.day/slip-dashboard';
    const AUTO_OPEN_QR = ${Boolean(autoOpenQr)};

    ${sharedQrClientFns}

    function renderQrSvg(payload) {
      const grid = encodeQrMatrix(payload);
      const n = grid.length;
      const quiet = 3;
      const total = n + quiet * 2;
      let d = '';
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (grid[r][c]) d += 'M' + (c + quiet) + ',' + (r + quiet) + 'h1v1h-1z';
        }
      }
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges">' +
        '<rect width="' + total + '" height="' + total + '" fill="#FFFFFF"/>' +
        '<path d="' + d + '" fill="#0F172A"/>' +
        '</svg>';
    }

    function openPromptPayModal(prefillAmount, fromEditSplit) {
      const ppId = cleanDigitsOnly(appSettings.promptPayId || '');
      const check = validatePromptPayId(ppId);
      const emptyBox = document.getElementById('qr-empty-state');
      const readyBox = document.getElementById('qr-ready-state');
      const backBtn = document.getElementById('btn-qr-back-edit');
      if (backBtn) backBtn.style.display = fromEditSplit ? 'inline-block' : 'none';

      if (!check.valid || check.empty) {
        emptyBox.style.display = 'block';
        readyBox.style.display = 'none';
      } else {
        emptyBox.style.display = 'none';
        readyBox.style.display = 'block';
        const amtStr = (typeof prefillAmount === 'number' && prefillAmount > 0) ? prefillAmount.toFixed(2) : '';
        document.getElementById('inp-qr-amount').value = amtStr;
        document.getElementById('btn-clear-qr-amt').style.display = amtStr ? 'inline-block' : 'none';
        updatePromptPayQrLive();
      }
      openDialogById('qr-modal');
    }

    function updatePromptPayQrLive() {
      const ppId = cleanDigitsOnly(appSettings.promptPayId || '');
      const ppName = (appSettings.promptPayName || '').trim();
      const rawAmt = document.getElementById('inp-qr-amount').value;
      const amt = parseFloat(rawAmt);
      const hasValidAmt = !isNaN(amt) && amt > 0 && amt <= 99999999.99;

      document.getElementById('btn-clear-qr-amt').style.display = rawAmt ? 'inline-block' : 'none';

      const payload = buildPromptPayPayload(ppId, hasValidAmt ? amt : 0);
      if (!payload) return;

      document.getElementById('pp-qr-svg-wrap').innerHTML = renderQrSvg(payload);

      const nameEl = document.getElementById('pp-disp-name');
      if (ppName) {
        nameEl.textContent = ppName;
        nameEl.style.display = 'block';
      } else {
        nameEl.style.display = 'none';
      }

      const typeLabel = (ppId.length === 10) ? '📱 ' : '🪪 ';
      document.getElementById('pp-disp-id').textContent = typeLabel + formatPromptPayDisplay(ppId, maskPromptPayDigits);
      document.getElementById('btn-pp-eye').textContent = maskPromptPayDigits ? '👁️' : '🙈';

      const amtPill = document.getElementById('pp-disp-amt');
      if (hasValidAmt) {
        amtPill.textContent = 'ยอดรับโอน ฿' + amt.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        amtPill.style.display = 'inline-block';
      } else {
        amtPill.style.display = 'none';
      }
    }

    function clearPromptPayAmount() {
      document.getElementById('inp-qr-amount').value = '';
      updatePromptPayQrLive();
    }

    function toggleMaskPromptPayId() {
      maskPromptPayDigits = !maskPromptPayDigits;
      updatePromptPayQrLive();
    }

    function jumpToPromptPaySettings() {
      closeDialogById('qr-modal');
      openSettingsModal('general', true);
    }

    function switchSettingsTab(tab) {
      ['general', 'data', 'help', 'about'].forEach(t => {
        const btn = document.getElementById('stab-' + t);
        const pane = document.getElementById('spane-' + t);
        const isActive = (t === tab);
        if (btn) {
          btn.className = 'settings-tab' + (isActive ? ' active' : '');
          btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        }
        if (pane) pane.className = 'settings-pane' + (isActive ? ' active' : '');
      });
      if (tab === 'about') {
        selectTipTier(selectedTipTier);
      }
    }

    let selectedTipTier = 49;
    function selectTipTier(amount) {
      selectedTipTier = Number(amount) || 0;
      const tierNames = {
        0: '✨ ระบุยอดเองตอนสแกน',
        49: '☕ Espresso • ฿49.00',
        99: '🧋 Signature Latte • ฿99.00',
        199: '🍰 Coffee Beans • ฿199.00'
      };
      document.querySelectorAll('.dev-tip-tier').forEach(btn => {
        const isSel = Number(btn.getAttribute('data-tier')) === selectedTipTier;
        btn.style.background = isSel ? 'rgba(56,189,248,0.18)' : '';
        btn.style.borderColor = isSel ? '#38BDF8' : '';
        btn.style.color = isSel ? '#38BDF8' : '';
      });
      const wrap = document.getElementById('dev-tip-qr-wrap');
      const label = document.getElementById('dev-tip-tier-label');
      if (wrap) {
        const payload = buildDevTipPromptPayPayload(selectedTipTier);
        wrap.innerHTML = renderQrSvg(payload);
      }
      if (label) {
        label.textContent = tierNames[selectedTipTier] || ('฿' + selectedTipTier.toFixed(2));
      }
    }

    window.__onTipQrSaved = function(savedDirect, hasErr) {
      const btn = document.getElementById('btn-save-tip-qr');
      if (btn) {
        btn.disabled = false;
        btn.textContent = '💾 บันทึก QR ลง Photos';
      }
      if (hasErr) {
        showAppToast('บันทึกรูปไม่สำเร็จ กรุณาลองใหม่');
      } else {
        let wasSupporter = false;
        try {
          wasSupporter = localStorage.getItem('sd_supporter_v1') === '1';
          localStorage.setItem('sd_supporter_v1', '1');
        } catch (e) {}
        if (!wasSupporter) {
          showBadgeUnlockCelebration({ ico: '💖', title: 'ผู้สนับสนุน Slip OS', desc: 'ขอบคุณที่เลี้ยงกาแฟ! ปลดล็อกกรอบทองพิเศษแล้ว' });
        } else if (savedDirect) {
          showAppToast('💖 บันทึก QR สำเร็จแล้ว ขอบคุณมากครับ');
        } else {
          showAppToast('📤 เปิด Share Sheet แล้ว แตะ "บันทึกรูปภาพ" ได้เลย');
        }
        updateBadgesHud(null);
      }
    };

    function saveTipQrToDevice() {
      const btn = document.getElementById('btn-save-tip-qr');
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ กำลังสร้างรูป QR...';
      }
      callAppAction('save_tip_qr', { amount: selectedTipTier });
    }

    function triggerCheckUpdate() {
      const btn = document.getElementById('btn-check-update');
      const box = document.getElementById('update-status-box');
      const steps = document.getElementById('update-copied-steps');
      if (steps) steps.style.display = 'none';
      if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังตรวจสอบเวอร์ชันล่าสุด...'; }
      if (box) { box.style.display = 'none'; box.innerHTML = ''; }
      if (USE_LIVE_BRIDGE) {
        callAppAction('check_update');
      } else {
        if (btn) { btn.disabled = false; btn.textContent = '🔍 เช็กเวอร์ชันล่าสุด'; }
        callAppAction('open_update_web');
      }
    }

    window.__onUpdateCheckResult = function(res) {
      const btn = document.getElementById('btn-check-update');
      const box = document.getElementById('update-status-box');
      if (btn) { btn.disabled = false; btn.textContent = '🔍 เช็กเวอร์ชันล่าสุด'; }
      if (!box || !res) return;
      box.style.display = 'block';
      if (!res.ok) {
        box.innerHTML = '<div style="color:#F87171; font-weight:700;">⚠️ ' + (res.error || 'ตรวจสอบไม่สำเร็จ') + '</div>';
        return;
      }
      if (!res.hasUpdate) {
        box.innerHTML = '<div style="color:#34D399; font-weight:700;">✅ คุณใช้เวอร์ชันล่าสุดแล้ว (v' + res.current + ')</div>';
        return;
      }
      box.innerHTML =
        '<div style="color:#38BDF8; font-weight:700; margin-bottom:6px;">✨ พบเวอร์ชันใหม่ v' + res.latest + ' (ของคุณ v' + res.current + ')</div>' +
        '<button type="button" class="btn-modal-save" style="width:100%; padding:8px 6px; font-size:11px; margin-bottom:6px;" onclick="runUpdateShortcut()">⚡ อัปเดตเวอร์ชันทันที</button>' +
        '<div class="backup-grid">' +
          '<button type="button" class="btn-backup" id="btn-copy-update-code" style="padding:8px 6px; font-size:10.5px;" onclick="triggerCopyUpdateCode()">📋 คัดลอกโค้ดล่าสุด</button>' +
          '<button type="button" class="btn-backup" style="padding:8px 6px; font-size:10.5px;" onclick="callAppAction(\\'open_update_web\\')">🌐 เปิดหน้าเว็บ</button>' +
        '</div>';
    };

    function runUpdateShortcut() {
      callAppAction('run_update_shortcut');
    }

    function triggerCopyUpdateCode() {
      const btn = document.getElementById('btn-copy-update-code');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังคัดลอก...'; }
      callAppAction('copy_update_code');
    }

    window.__onUpdateCodeCopied = function(res) {
      const btn = document.getElementById('btn-copy-update-code');
      const steps = document.getElementById('update-copied-steps');
      if (btn) { btn.disabled = false; btn.textContent = '📋 คัดลอกโค้ดล่าสุด'; }
      if (res && res.ok) {
        if (steps) steps.style.display = 'block';
        showToast('✅ คัดลอกโค้ด v' + (res.latest || CLIENT_APP_VERSION) + ' แล้ว! วางทับใน Scriptable ได้เลย');
      } else {
        showToast('⚠️ ' + ((res && res.error) || 'คัดลอกโค้ดไม่สำเร็จ'));
      }
    };

    function openFbFaqPost() {
      if (USE_LIVE_BRIDGE) {
        callAppAction('open_fb_faq');
      } else {
        window.open('https://www.facebook.com/share/p/1DR8HM1B7V/', '_blank');
      }
    }

    function onFeedbackCaseTypeChange() {
      const sel = document.getElementById('fb-case-type');
      const note = document.getElementById('fb-skip-faq-note');
      if (!sel || !note) return;
      note.style.display = sel.value.includes('ควรบันทึก') ? 'block' : 'none';
    }

    function submitProblemFeedback() {
      openDialogById('faq-confirm-modal');
    }

    function confirmSubmitProblemFeedback() {
      closeDialogById('faq-confirm-modal');
      const caseType = (document.getElementById('fb-case-type') || {}).value || '';
      const channel = (document.getElementById('fb-channel') || {}).value || '';
      const rawText = ((document.getElementById('fb-raw-text') || {}).value || '').trim();
      if (!FEEDBACK_FORM_BASE) { alert('Feedback form is disabled in this fork.'); return; }
      const url = FEEDBACK_FORM_BASE +
        '&entry.831280659=' + encodeURIComponent(caseType) +
        '&entry.709112119=' + encodeURIComponent(channel) +
        '&entry.137111739=' + encodeURIComponent(rawText) +
        '&entry.441039314=' + encodeURIComponent('v' + CLIENT_APP_VERSION);
      if (USE_LIVE_BRIDGE) {
        callAppAction('open_feedback_form', { url });
      } else {
        window.open(url, '_blank');
      }
    }

    function reportEditItemIssue() {
      const rec = appData.find(x => x.id === editingItemId);
      closeDialogById('edit-item-modal');
      openSettingsModal('help', false);
      const caseSel = document.getElementById('fb-case-type');
      const chSel = document.getElementById('fb-channel');
      const ta = document.getElementById('fb-raw-text');
      if (caseSel) {
        caseSel.value = '✏️ บันทึกเข้าแล้ว แต่อ่านข้อมูลผิด';
        onFeedbackCaseTypeChange();
      }
      if (chSel && rec) {
        chSel.value = (rec.channel === 'card' || (rec.bank && rec.bank.includes('💳')))
          ? '🔔 Notification / SMS บัตรเครดิต'
          : '🖼️ สลิปรูปภาพ (e-Slip)';
      }
      if (ta && rec) {
        ta.value = '[' + (rec.bank || '') + '] ร้านที่อ่านได้: ' + (rec.rawReceiver || rec.receiver || '') + ' | ยอด: ' + rec.amount;
      }
    }

    function applyTheme(theme) {
      const t = (theme === 'light') ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', t);
    }

    function selectThemeOption(theme, previewLive = true) {
      selectedThemeDraft = (theme === 'light') ? 'light' : 'dark';
      const btnDark = document.getElementById('btn-theme-dark');
      const btnLight = document.getElementById('btn-theme-light');
      if (btnDark) btnDark.className = 'theme-opt-btn' + (selectedThemeDraft === 'dark' ? ' active' : '');
      if (btnLight) btnLight.className = 'theme-opt-btn' + (selectedThemeDraft === 'light' ? ' active' : '');
      if (previewLive) applyTheme(selectedThemeDraft);
    }

    function openSettingsModal(initialTab, focusPromptPay) {
      const budgetInp = document.getElementById('inp-budget');
      budgetInp.value = Number(appSettings.monthlyBudget) > 0 ? Number(appSettings.monthlyBudget) : '';

      const ppIdInp = document.getElementById('inp-pp-id');
      const ppNameInp = document.getElementById('inp-pp-name');
      const showWidgetQrInp = document.getElementById('inp-show-widget-qr');
      const autoArchInp = document.getElementById('inp-auto-archive');
      const ppErr = document.getElementById('pp-err-msg');
      ppIdInp.value = appSettings.promptPayId ? formatPromptPayDisplay(cleanDigitsOnly(appSettings.promptPayId), false) : '';
      ppNameInp.value = appSettings.promptPayName || '';
      if (showWidgetQrInp) showWidgetQrInp.checked = (appSettings.showWidgetQr !== false);
      if (autoArchInp) autoArchInp.checked = Boolean(appSettings.autoArchive18m);
      selectThemeOption(appSettings.theme === 'light' ? 'light' : 'dark', false);
      const cycleCfg = normalizeCycleConfig(appSettings);
      const paydayInp = document.getElementById('inp-payday-date');
      if (paydayInp) paydayInp.value = cycleCfg.paydayDate > 1 ? String(cycleCfg.paydayDate) : '27';
      selectCycleMode(cycleCfg.cycleMode);

      ['gen-det-pp', 'gen-det-budget', 'gen-det-cycle', 'gen-det-theme', 'gen-det-cats'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.open = false;
      });
      renderCustomCategoriesManager();
      if (focusPromptPay) {
        const ppDet = document.getElementById('gen-det-pp');
        if (ppDet) ppDet.open = true;
      }
      const sumPp = document.getElementById('gen-sum-pp');
      const sumBud = document.getElementById('gen-sum-budget');
      const sumCyc = document.getElementById('gen-sum-cycle');
      const sumThm = document.getElementById('gen-sum-theme');
      if (sumPp) sumPp.textContent = (appSettings.promptPayId ? 'ผูกแล้ว ▾' : 'ยังไม่ผูก ▾');
      if (sumBud) sumBud.textContent = (Number(appSettings.monthlyBudget) > 0 ? ('฿' + Math.round(Number(appSettings.monthlyBudget)).toLocaleString() + ' ▾') : 'ปิด ▾');
      if (sumCyc) sumCyc.textContent = (cycleCfg.cycleMode === 'payday' ? ('วันที่ ' + cycleCfg.paydayDate + ' ▾') : 'ปฏิทินปกติ ▾');
      if (sumThm) sumThm.textContent = (appSettings.theme === 'light' ? '☀️ Light ▾' : '🌙 Dark ▾');

      ppIdInp.style.border = '1px solid #2B303E';
      ppErr.style.display = 'none';

      document.getElementById('settings-csv-count').textContent = (appData ? appData.length : 0) + ' รายการ';

      const memObj = appSettings.merchantMemory || {};
      const keys = Object.keys(memObj);
      document.getElementById('mem-count').textContent = keys.length;

      const memList = document.getElementById('mem-list');
      memList.innerHTML = '';
      if (keys.length === 0) {
        const emptyEl = document.createElement('div');
        emptyEl.style.fontSize = '10px';
        emptyEl.style.color = '#64748B';
        emptyEl.textContent = 'ยังไม่มีรายการที่จำไว้ (ลองเปลี่ยนหมวดหมู่หรือแก้ชื่อร้านในประวัติรายการ ระบบจะจำให้อัตโนมัติ)';
        memList.appendChild(emptyEl);
      } else {
        keys.forEach(k => {
          const rule = memObj[k];
          const row = document.createElement('div');
          row.className = 'mem-item';

          const txt = document.createElement('div');
          txt.className = 'mem-text';
          const fromLabel = rule.rawName || k;
          const toLabel = rule.alias ? (' → ' + rule.alias) : '';
          txt.textContent = fromLabel + toLabel + ' [' + (rule.category || '📦 ทั่วไป') + ']';

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn-mem-del';
          delBtn.textContent = '✕';
          delBtn.onclick = () => callAppAction('delete_merchant_rule', { key: k });

          row.appendChild(txt);
          row.appendChild(delBtn);
          memList.appendChild(row);
        });
      }

      switchSettingsTab(initialTab || 'general');
      openDialogById('settings-modal');

      if (focusPromptPay) {
        setTimeout(() => {
          ppIdInp.removeAttribute('disabled');
          ppIdInp.focus();
        }, 60);
      }
    }

    function saveGeneralSettings() {
      const budgetVal = Math.max(0, parseFloat(document.getElementById('inp-budget').value) || 0);
      const ppIdInp = document.getElementById('inp-pp-id');
      const ppNameVal = document.getElementById('inp-pp-name').value.trim();
      const showWidgetQrEl = document.getElementById('inp-show-widget-qr');
      const showWidgetQr = showWidgetQrEl ? Boolean(showWidgetQrEl.checked) : true;
      const ppErr = document.getElementById('pp-err-msg');

      const v = validatePromptPayId(ppIdInp.value);
      if (!v.valid) {
        ppIdInp.style.border = '1px solid #EF4444';
        ppErr.textContent = '⚠️ ' + v.error;
        ppErr.style.display = 'block';
        ppIdInp.focus();
        return;
      }

      const rawPayday = parseInt((document.getElementById('inp-payday-date') || {}).value, 10);
      const finalPayday = (selectedCycleModeDraft === 'payday' && !isNaN(rawPayday) && rawPayday >= 1 && rawPayday <= 31) ? rawPayday : 1;
      const finalCycleMode = (selectedCycleModeDraft === 'payday' && finalPayday > 1) ? 'payday' : 'calendar';

      ppIdInp.style.border = '1px solid #2B303E';
      ppErr.style.display = 'none';
      appSettings.monthlyBudget = budgetVal;
      appSettings.promptPayId = v.digits;
      appSettings.promptPayName = ppNameVal;
      appSettings.showWidgetQr = showWidgetQr;
      appSettings.theme = selectedThemeDraft;
      appSettings.cycleMode = finalCycleMode;
      appSettings.paydayDate = finalPayday;
      selectedYM = getCurrentCycleYM();
      applyTheme(selectedThemeDraft);

      callAppAction('save_settings', {
        budget: budgetVal,
        ppId: v.digits,
        ppName: ppNameVal,
        showWidgetQr: showWidgetQr ? '1' : '0',
        theme: selectedThemeDraft,
        cycleMode: finalCycleMode,
        paydayDate: finalPayday
      });

      if (USE_LIVE_BRIDGE) {
        closeDialogById('settings-modal');
        render();
        showAppToast('✅ บันทึกการตั้งค่าแล้ว');
      }
    }

    function shareAppWithFriends() {
      if (navigator.share) {
        navigator.share({
          title: 'SlipDashboard — ระบบจดรายจ่ายอัตโนมัติจากสลิปบน iPhone',
          text: 'ชวนใช้ SlipDashboard จดรายจ่ายจากสลิปอัตโนมัติบน iPhone ฟรี 100% ข้อมูลเก็บใน iCloud ส่วนตัว',
          url: SHARE_APP_URL
        }).catch(err => {
          if (err && err.name !== 'AbortError') callAppAction('share_app_link');
        });
      } else {
        callAppAction('share_app_link');
      }
    }

    function copyShareLink() {
      const btn = document.getElementById('btn-copy-share');
      const showCopied = () => {
        btn.textContent = '✅ คัดลอกแล้ว!';
        btn.style.color = '#34D399';
        btn.style.borderColor = '#10B981';
        setTimeout(() => {
          btn.textContent = '📋 คัดลอกลิงก์';
          btn.style.color = '#E2E8F0';
          btn.style.borderColor = '#333B4F';
        }, 2000);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(SHARE_APP_URL).then(showCopied).catch(() => {
          fallbackCopyText(SHARE_APP_URL);
          showCopied();
        });
      } else {
        fallbackCopyText(SHARE_APP_URL);
        showCopied();
      }
    }

    function fallbackCopyText(txt) {
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
    }

    function initDrawerButtons() {
      const catGrid = document.getElementById('drawer-cat-grid');
      catGrid.innerHTML = '';
      getAllCategories().forEach(cat => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cat-btn' + (cat === currentCategory ? ' active' : '');
        btn.textContent = cat;
        btn.onclick = () => {
          currentCategory = cat;
          catGrid.querySelectorAll('.cat-btn').forEach(b => b.className = 'cat-btn');
          btn.className = 'cat-btn active';
        };
        catGrid.appendChild(btn);
      });

      const chGrid = document.getElementById('drawer-ch-grid');
      chGrid.innerHTML = '';
      ALL_CHANNELS.forEach(ch => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cat-btn' + (ch === currentChannel ? ' active' : '');
        btn.textContent = ch;
        btn.onclick = () => {
          currentChannel = ch;
          chGrid.querySelectorAll('.cat-btn').forEach(b => b.className = 'cat-btn');
          btn.className = 'cat-btn active';
        };
        chGrid.appendChild(btn);
      });

      ['inp-amount', 'edit-inp-amount', 'inp-pp-id'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('input', () => {
          el.style.border = '1px solid #2B303E';
          if (id === 'inp-pp-id') {
            const errEl = document.getElementById('pp-err-msg');
            if (errEl) errEl.style.display = 'none';
          }
        });
      });
    }

    function saveQuickAdd() {
      const inpAmt = document.getElementById('inp-amount');
      const amt = parseFloat(inpAmt.value);
      const rec = document.getElementById('inp-receiver').value.trim();
      const note = document.getElementById('inp-note').value.trim();
      const dt = document.getElementById('inp-date').value;

      if (isNaN(amt) || amt <= 0) {
        inpAmt.style.border = '1px solid #EF4444';
        inpAmt.focus();
        return;
      }

      const curEl = document.getElementById('inp-currency');
      const cur = (curEl && curEl.value) ? curEl.value : 'THB';

      callAppAction("quick_add", {
        amount: amt,
        currency: cur,
        receiver: rec || 'ค่าใช้จ่ายทั่วไป',
        category: currentCategory,
        channel: currentChannel,
        note: note,
        date: dt
      });
    }

    function triggerExportCSV(onlyFiltered = false) {
      const exportRows = onlyFiltered ? (lastFilteredList || []) : (appData || []);
      if (exportRows.length === 0) {
        if (!onlyFiltered) {
          const btn = document.getElementById('btn-settings-csv');
          if (btn) {
            btn.textContent = '⚠️ ยังไม่มีรายการให้ส่งออก';
            setTimeout(() => { btn.textContent = '📤 ส่งออกไฟล์ CSV'; }, 1800);
          }
        } else {
          showAppToast('⚠️ ไม่มีรายการที่ตรงกับตัวกรอง');
        }
        return;
      }
      const headers = ["วันที่", "เวลา", "รายการ/ผู้รับ", "หมายเหตุ", "หมวดหมู่", "จำนวนเงิน(บาท)", "ช่องทาง/ธนาคาร", "เลขอ้างอิง"];
      const rows = exportRows.map(r => {
        const d = safeDate(r.date);
        const dateStr = toLocalYMD(d);
        const timeStr = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
        return [
          '"' + dateStr + '"',
          '"' + timeStr + '"',
          '"' + (r.receiver || '').replace(/"/g, '""') + '"',
          '"' + (r.note || '').replace(/"/g, '""') + '"',
          '"' + (r.category || '📦 ทั่วไป').replace(/"/g, '""') + '"',
          Number(r.amount || 0).toFixed(2),
          '"' + (r.bank || '').replace(/"/g, '""') + '"',
          '"' + (r.ref || '').replace(/"/g, '""') + '"'
        ].join(",");
      });

      const csvContent = "\\uFEFF" + [headers.join(","), ...rows].join("\\n");
      const filename = (onlyFiltered ? "Expense_Filtered_" : "Expense_Export_") + toLocalYMD(new Date()) + ".csv";
      try { localStorage.setItem('sd_used_export', '1'); } catch (e) {}

      if (navigator.share) {
        try {
          const file = new File([csvContent], filename, { type: "text/csv;charset=utf-8" });
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            navigator.share({ files: [file], title: filename });
            return;
          }
        } catch (e) {}
      }

      closeDialogById('settings-modal');
      document.getElementById('export-text').value = csvContent;
      openDialogById('export-modal');
    }

    function copyCsvText() {
      const el = document.getElementById('export-text');
      el.select();
      el.setSelectionRange(0, 99999);
      if (navigator.clipboard) {
        navigator.clipboard.writeText(el.value);
      } else {
        document.execCommand('copy');
      }
      const btn = document.getElementById('btn-copy-csv');
      btn.textContent = '✅ คัดลอกแล้ว!';
      btn.style.background = '#059669';
      setTimeout(() => {
        btn.textContent = '📋 คัดลอกข้อมูล';
        btn.style.background = '#10B981';
      }, 2000);
    }

    function setupViewportLock() {
      document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
      document.addEventListener('gesturechange', (e) => e.preventDefault(), { passive: false });
      document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });
    }

    function setupForegroundAutoSync() {
      if (!USE_LIVE_BRIDGE) return;
      let lastSyncTs = Date.now();
      const triggerReload = () => {
        const nowTs = Date.now();
        if ((nowTs - lastSyncTs) < 600) return;
        lastSyncTs = nowTs;
        callAppAction('reload_state');
      };
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') triggerReload();
      });
      window.addEventListener('focus', triggerReload);
    }

    let retentionBackupDone = false;
    let currentAnnouncementDate = '';
    let activeHashtag = '';
    let lastFilteredList = [];
    let filterDateFrom = '';
    let filterDateTo = '';
    let tagSummaryAllMonths = false;
    let hashtagAllMonths = true;
    let activeBankFilter = '';
    let splitPeopleCount = 2;
    let splitOriginalTotal = 0;
    let splitAppliedToEdit = false;

    function getKnownHashtags() {
      const stats = {};
      (appData || []).forEach(r => {
        const m = String(r.note || '').match(/#[A-Za-z0-9ก-๙_]+/g);
        if (!m) return;
        const ts = safeDate(r.date).getTime();
        m.forEach(t => {
          const key = t.toLowerCase();
          if (!stats[key]) stats[key] = { tag: t, count: 0, lastTs: 0 };
          stats[key].count += 1;
          if (ts > stats[key].lastTs) {
            stats[key].lastTs = ts;
            stats[key].tag = t;
          }
        });
      });
      return Object.values(stats)
        .sort((a, b) => (b.lastTs - a.lastTs) || (b.count - a.count))
        .map(x => x.tag);
    }

    function renderTagSuggestions(containerId, inputId) {
      const box = document.getElementById(containerId);
      const inp = document.getElementById(inputId);
      if (!box || !inp) return;
      let tags = getKnownHashtags();
      box.innerHTML = '';
      if (tags.length === 0) {
        box.classList.remove('show');
        return;
      }
      const curVal = inp.value || '';
      const curLower = curVal.toLowerCase();
      // ถ้ากำลังพิมพ์คำที่มี # (เช่น "#ญ") ให้กรองแท็กที่ตรงขึ้นมาไว้ด้านหน้า
      const typingMatch = curVal.match(/#([A-Za-z0-9ก-๙_]+)$/);
      if (typingMatch) {
        const q = typingMatch[1].toLowerCase();
        const matched = tags.filter(t => t.toLowerCase().includes(q));
        if (matched.length > 0) tags = matched;
      }
      tags.slice(0, 15).forEach(tag => {
        const isUsed = curLower.includes(tag.toLowerCase());
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tag-suggest-btn' + (isUsed ? ' active' : '');
        btn.textContent = tag;
        btn.onclick = () => {
          const val = inp.value || '';
          const words = val.trim() ? val.trim().split(/\s+/) : [];
          const hasTag = words.some(w => w.toLowerCase() === tag.toLowerCase());
          if (hasTag) {
            inp.value = words.filter(w => w.toLowerCase() !== tag.toLowerCase()).join(' ');
          } else if (/#[A-Za-z0-9ก-๙_]+$/.test(val.trim())) {
            inp.value = val.trim().replace(/#[A-Za-z0-9ก-๙_]+$/, tag);
          } else {
            inp.value = (val.trim() ? val.trim() + ' ' : '') + tag;
          }
          renderTagSuggestions(containerId, inputId);
        };
        box.appendChild(btn);
      });
      box.classList.add('show');
    }

    function toggleHashtagFilter(tag) {
      if (!tag) {
        activeHashtag = '';
      } else {
        activeHashtag = (activeHashtag.toLowerCase() === tag.toLowerCase()) ? '' : tag;
      }
      visibleHistoryLimit = 20;
      render();
    }

    function toggleHashtagScope() {
      hashtagAllMonths = !hashtagAllMonths;
      visibleHistoryLimit = 20;
      render();
    }

    let selectedCycleModeDraft = 'calendar';
    function selectCycleMode(mode) {
      selectedCycleModeDraft = (mode === 'payday') ? 'payday' : 'calendar';
      const btnCal = document.getElementById('btn-cycle-cal');
      const btnPay = document.getElementById('btn-cycle-pay');
      const wrap = document.getElementById('payday-config-wrap');
      if (btnCal) btnCal.className = 'theme-opt-btn' + (selectedCycleModeDraft === 'calendar' ? ' active' : '');
      if (btnPay) btnPay.className = 'theme-opt-btn' + (selectedCycleModeDraft === 'payday' ? ' active' : '');
      if (wrap) wrap.style.display = (selectedCycleModeDraft === 'payday') ? 'block' : 'none';
      updateCyclePreview();
    }

    function updateCyclePreview() {
      const note = document.getElementById('cycle-preview-note');
      if (!note) return;
      if (selectedCycleModeDraft !== 'payday') {
        note.textContent = 'รอบปัจจุบัน: วันที่ 1 ถึงสิ้นเดือนตามปฏิทิน';
        return;
      }
      const rawDay = parseInt((document.getElementById('inp-payday-date') || {}).value, 10);
      const day = (!isNaN(rawDay) && rawDay >= 1 && rawDay <= 31) ? rawDay : 27;
      const previewSettings = { cycleMode: 'payday', paydayDate: day };
      const curYM = getBillingCycleKeyForDate(new Date(), previewSettings);
      const info = getBillingCycleForKey(curYM, previewSettings);
      const s = info.start;
      const e = info.end;
      note.textContent = 'ตัวอย่างรอบนี้: ' + s.getDate() + ' ' + THAI_MONTHS_SHORT[s.getMonth()] + ' - ' + e.getDate() + ' ' + THAI_MONTHS_SHORT[e.getMonth()] + ' (' + info.days + ' วัน)';
    }

    let installmentMonths = 3;
    function toggleInstallmentPanel() {
      const panel = document.getElementById('installment-panel');
      const splitPanel = document.getElementById('split-bill-panel');
      if (splitPanel) splitPanel.classList.remove('show');
      if (!panel) return;
      panel.classList.toggle('show');
      updateInstallmentPreview();
    }

    function stepInstallmentMonths(delta) {
      installmentMonths = Math.max(2, Math.min(60, installmentMonths + delta));
      updateInstallmentPreview();
    }

    function updateInstallmentPreview() {
      const lbl = document.getElementById('inst-months-label');
      const perEl = document.getElementById('inst-per-month');
      const total = parseFloat((document.getElementById('edit-inp-amount') || {}).value) || 0;
      const per = total > 0 ? Math.floor((total / installmentMonths) * 100) / 100 : 0;
      if (lbl) lbl.textContent = installmentMonths + ' เดือน';
      if (perEl) perEl.textContent = 'งวดละ ฿' + per.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function applyInstallmentSplit() {
      if (!editingItemId) return;
      const total = parseFloat((document.getElementById('edit-inp-amount') || {}).value) || 0;
      if (!(total > 0)) {
        showAppToast('⚠️ กรุณาระบุยอดเงินก่อนแบ่งผ่อน');
        return;
      }
      callAppAction('split_installment', { id: editingItemId, months: installmentMonths });
      closeDialogById('edit-item-modal');
    }

    function toggleSplitBillPanel() {
      const panel = document.getElementById('split-bill-panel');
      const instPanel = document.getElementById('installment-panel');
      if (instPanel) instPanel.classList.remove('show');
      if (!panel) return;
      panel.classList.toggle('show');
      updateSplitPreview();
    }

    function stepSplitPeople(delta) {
      splitPeopleCount = Math.max(2, Math.min(20, splitPeopleCount + delta));
      updateSplitPreview();
    }

    function onEditAmountInput() {
      splitAppliedToEdit = false;
      splitOriginalTotal = parseFloat((document.getElementById('edit-inp-amount') || {}).value) || 0;
      updateSplitPreview();
      updateInstallmentPreview();
    }

    function getSplitPerPerson() {
      const total = splitAppliedToEdit
        ? splitOriginalTotal
        : (parseFloat((document.getElementById('edit-inp-amount') || {}).value) || 0);
      if (!(total > 0)) return 0;
      return Math.round((total / splitPeopleCount) * 100) / 100;
    }

    function updateSplitPreview() {
      const lbl = document.getElementById('split-people-label');
      const perEl = document.getElementById('split-per-person');
      if (lbl) lbl.textContent = splitPeopleCount + ' คน';
      if (perEl) perEl.textContent = 'คนละ ฿' + getSplitPerPerson().toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function applySplitToQr() {
      const per = getSplitPerPerson();
      if (!(per > 0)) return;
      closeDialogById('edit-item-modal');
      openPromptPayModal(per, true);
    }

    function backFromQrToEdit() {
      closeDialogById('qr-modal');
      openDialogById('edit-item-modal');
    }

    function applySplitToEditAmount() {
      const amtEl = document.getElementById('edit-inp-amount');
      const noteEl = document.getElementById('edit-inp-note');
      if (!splitAppliedToEdit) {
        splitOriginalTotal = parseFloat(amtEl.value) || 0;
        splitAppliedToEdit = true;
      }
      const per = getSplitPerPerson();
      if (!(per > 0)) return;
      amtEl.value = per.toFixed(2);
      const tag = '[หาร ' + splitPeopleCount + ' คน จาก ฿' + Math.round(splitOriginalTotal).toLocaleString() + ']';
      if (noteEl && !noteEl.value.includes('หาร ')) {
        noteEl.value = (noteEl.value.trim() ? noteEl.value.trim() + ' ' : '') + tag;
      }
      updateSplitPreview();
      showAppToast('✂️ ปรับยอดเป็นส่วนของคุณแล้ว กดบันทึกได้เลย');
    }

    function getExact18MonthCutoffClient(refNow) {
      const d = refNow ? new Date(refNow) : new Date();
      d.setMonth(d.getMonth() - 18);
      return d;
    }

    function evaluateRetentionBanner() {
      const banner = document.getElementById('retention-banner');
      if (!banner) return;
      if (appSettings && appSettings.autoArchive18m) {
        banner.classList.remove('show');
        return;
      }
      try {
        const snoozeUntil = Number(localStorage.getItem('slip_retention_snooze_until') || 0);
        if (snoozeUntil > Date.now()) {
          banner.classList.remove('show');
          return;
        }
      } catch (e) {}

      const cutoffMs = getExact18MonthCutoffClient(new Date()).getTime();
      let oldCount = 0;
      const list = Array.isArray(appData) ? appData : [];
      for (let i = 0; i < list.length; i++) {
        if (safeDate(list[i].date).getTime() < cutoffMs) oldCount++;
      }
      const approxBytes = JSON.stringify(list).length;
      const shouldShow = (oldCount >= 1000) || (oldCount > 0 && approxBytes >= 1.5 * 1024 * 1024);
      if (!shouldShow) {
        banner.classList.remove('show');
        return;
      }
      const approxKb = Math.max(1, Math.round((approxBytes * (oldCount / Math.max(1, list.length))) / 1024));
      const msgEl = document.getElementById('retention-msg');
      if (msgEl) {
        msgEl.textContent = '📦 พบข้อมูลรายจ่ายเก่ากว่า 18 เดือน (จำนวน ' + oldCount.toLocaleString() + ' รายการ • ~' + approxKb.toLocaleString() + ' KB) แนะนำให้สำรองข้อมูล (Backup) เก็บไว้ก่อนลบ เพื่อช่วยให้แอปทำงานได้รวดเร็วเหมือนใหม่';
      }
      const delBtn = document.getElementById('btn-retention-delete');
      if (delBtn) delBtn.disabled = !retentionBackupDone;
      banner.classList.add('show');
    }

    function triggerRetentionBackup() {
      callAppAction('backup_old_records');
    }

    window.__onRetentionBackupDone = function() {
      retentionBackupDone = true;
      const delBtn = document.getElementById('btn-retention-delete');
      if (delBtn) delBtn.disabled = false;
      showAppToast('✅ สำรองข้อมูลเรียบร้อย ปลดล็อกปุ่มลบแล้ว');
    };

    function confirmRetentionDelete() {
      if (!retentionBackupDone) {
        showAppToast('⚠️ กรุณากดสำรองข้อมูลก่อนลบ');
        return;
      }
      if (!confirm('ยืนยันลบเฉพาะรายการที่เก่ากว่า 18 เดือนย้อนหลัง? (ข้อมูลภายใน 18 เดือนล่าสุดจะยังคงอยู่ครบถ้วน)')) return;
      callAppAction('cleanup_old_records');
      if (!USE_LIVE_BRIDGE) {
        const cutoffMs = getExact18MonthCutoffClient(new Date()).getTime();
        appData = (appData || []).filter(r => safeDate(r.date).getTime() >= cutoffMs);
        render();
        showAppToast('🗑️ ลบข้อมูลเก่ากว่า 18 เดือนแล้ว');
      }
    }

    function snoozeRetentionBanner() {
      try {
        const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
        localStorage.setItem('slip_retention_snooze_until', String(Date.now() + thirtyDaysMs));
      } catch (e) {}
      const banner = document.getElementById('retention-banner');
      if (banner) banner.classList.remove('show');
      showAppToast('⏰ เลื่อนการแจ้งเตือนออกไป 30 วัน');
    }

    function toggleAutoArchiveSetting(enabled) {
      appSettings.autoArchive18m = Boolean(enabled);
      callAppAction('save_auto_archive', { autoArchive18m: enabled ? '1' : '0' });
      evaluateRetentionBanner();
    }

    window.__showAnnouncementModal = function(payload) {
      if (!payload || !payload.active) return;
      const backdrop = document.getElementById('ann-modal-backdrop');
      if (!backdrop) return;
      currentAnnouncementDate = String(payload.date || '').trim();
      const imgEl = document.getElementById('ann-img');
      if (imgEl) {
        if (payload.imageUrl) {
          imgEl.src = payload.imageUrl;
          imgEl.style.display = 'block';
        } else {
          imgEl.style.display = 'none';
        }
      }
      document.getElementById('ann-date').textContent = currentAnnouncementDate ? ('📣 ประกาศ • ' + currentAnnouncementDate) : '📣 ประกาศจากผู้พัฒนา';
      document.getElementById('ann-title').textContent = payload.title || 'อัปเดตใหม่';
      document.getElementById('ann-msg').textContent = payload.message || '';
      document.getElementById('ann-btn').textContent = payload.buttonText || 'รับทราบ';
      const updBtn = document.getElementById('ann-update-btn');
      if (updBtn) {
        const hasVersionMention = /อัปเดต|เวอร์ชัน|v\d+\.\d+/i.test((payload.title || '') + ' ' + (payload.message || ''));
        updBtn.style.display = (payload.showUpdateBtn === true || (payload.showUpdateBtn !== false && hasVersionMention)) ? 'block' : 'none';
      }
      backdrop.classList.add('show');
    };

    function runUpdateFromAnnouncement() {
      closeAnnouncementModal();
      openSettingsModal('help', false);
      runUpdateShortcut();
    }

    function closeAnnouncementModal() {
      const backdrop = document.getElementById('ann-modal-backdrop');
      if (backdrop) backdrop.classList.remove('show');
    }

    function acknowledgeAnnouncement() {
      closeAnnouncementModal();
      if (currentAnnouncementDate) {
        callAppAction('ack_announcement', { date: currentAnnouncementDate });
      }
    }

    let activeQuickFilter = '';
    const coachSeedVal = (function() {
      const base = new Date().getDate() + (appData ? appData.length : 0);
      try {
        const prev = parseInt(localStorage.getItem('sd_coach_seed') || '0', 10) || 0;
        const next = (prev + 1 + (base % 5)) % 97;
        localStorage.setItem('sd_coach_seed', String(next));
        return next;
      } catch (e) { return base; }
    })();

    function togglePrivacyBlur() {
      const isBlurred = document.body.classList.toggle('privacy-blur');
      appSettings.privacyMode = isBlurred;
      const btn = document.getElementById('btn-privacy-toggle');
      if (btn) btn.textContent = isBlurred ? '🙈' : '👁️';
      try { localStorage.setItem('sd_privacy_blur', isBlurred ? '1' : '0'); } catch (e) {}
      callAppAction('save_privacy_mode', { privacyMode: isBlurred ? '1' : '0' });
    }

    function initPrivacyBlur() {
      let enabled = Boolean(appSettings && appSettings.privacyMode);
      try {
        if (!enabled && localStorage.getItem('sd_privacy_blur') === '1' && appSettings.privacyMode === undefined) enabled = true;
      } catch (e) {}
      if (enabled) {
        document.body.classList.add('privacy-blur');
        const btn = document.getElementById('btn-privacy-toggle');
        if (btn) btn.textContent = '🙈';
      }
    }

    function toggleChartCollapse() {
      const box = document.getElementById('chart-box');
      const btn = document.getElementById('btn-chart-collapse');
      if (!box) return;
      const collapsed = box.classList.toggle('is-collapsed');
      if (btn) btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      try { localStorage.setItem('sd_chart_collapsed_v1', collapsed ? '1' : '0'); } catch (e) {}
    }

    function initChartCollapse() {
      try {
        if (localStorage.getItem('sd_chart_collapsed_v1') === '1') {
          const box = document.getElementById('chart-box');
          const btn = document.getElementById('btn-chart-collapse');
          if (box) box.classList.add('is-collapsed');
          if (btn) btn.setAttribute('aria-expanded', 'false');
        }
      } catch (e) {}
    }

    function onInsightsToggle(isOpen) {
      const sumEl = document.getElementById('insights-collapsed-summary');
      if (sumEl) sumEl.textContent = isOpen ? 'ซ่อน ▴' : 'แตะเพื่อดู ▾';
      try {
        localStorage.setItem('sd_insights_open', isOpen ? '1' : '0');
        if (isOpen) localStorage.setItem('sd_used_insights', '1');
      } catch (e) {}
    }

    function initInsightsBox() {
      try {
        const el = document.getElementById('insights-details');
        const isOpen = Boolean(el && localStorage.getItem('sd_insights_open') === '1');
        if (el && isOpen) el.open = true;
        const sumEl = document.getElementById('insights-collapsed-summary');
        if (sumEl) sumEl.textContent = isOpen ? 'ซ่อน ▴' : 'แตะเพื่อดู ▾';
      } catch (e) {}
    }

    function formatThaiShortDay(ymd) {
      const parts = String(ymd || '').split('-').map(Number);
      if (parts.length !== 3 || !parts[1] || !parts[2]) return ymd;
      return parts[2] + ' ' + (THAI_MONTHS_SHORT[parts[1] - 1] || '');
    }

    function toggleQuickFilter(qf) {
      activeQuickFilter = (activeQuickFilter === qf) ? '' : qf;
      document.querySelectorAll('.qchip').forEach(ch => {
        ch.classList.toggle('active', ch.getAttribute('data-qf') === activeQuickFilter);
      });
      visibleHistoryLimit = 20;
      render();
    }

    function selectHeatmapDay(ymd) {
      const key = 'DAY:' + ymd;
      activeQuickFilter = (activeQuickFilter === key) ? '' : key;
      document.querySelectorAll('.qchip').forEach(ch => ch.classList.remove('active'));
      visibleHistoryLimit = 20;
      render();
    }

    function toggleDateRangeBar() {
      const bar = document.getElementById('date-range-bar');
      const chip = document.getElementById('qchip-daterange');
      if (!bar) return;
      const show = !bar.classList.contains('show');
      bar.classList.toggle('show', show);
      if (chip) chip.classList.toggle('active', show || Boolean(filterDateFrom || filterDateTo));
    }

    function onDateRangeChange() {
      const fromEl = document.getElementById('filter-date-from');
      const toEl = document.getElementById('filter-date-to');
      filterDateFrom = (fromEl && fromEl.value) ? fromEl.value : '';
      filterDateTo = (toEl && toEl.value) ? toEl.value : '';
      const chip = document.getElementById('qchip-daterange');
      if (chip) chip.classList.toggle('active', Boolean(filterDateFrom || filterDateTo));
      visibleHistoryLimit = 20;
      render();
    }

    function clearDateRangeFilter() {
      filterDateFrom = '';
      filterDateTo = '';
      const fromEl = document.getElementById('filter-date-from');
      const toEl = document.getElementById('filter-date-to');
      if (fromEl) fromEl.value = '';
      if (toEl) toEl.value = '';
      const bar = document.getElementById('date-range-bar');
      const chip = document.getElementById('qchip-daterange');
      if (bar) bar.classList.remove('show');
      if (chip) chip.classList.remove('active');
      visibleHistoryLimit = 20;
      render();
    }

    function onTagSummaryToggle(isOpen) {
      const lbl = document.getElementById('tag-summary-collapsed-lbl');
      if (lbl) lbl.textContent = isOpen ? 'ซ่อน ▴' : 'แตะเพื่อดู ▾';
    }

    function toggleTagSummaryScope() {
      tagSummaryAllMonths = !tagSummaryAllMonths;
      renderTagSummaryBox();
    }

    function renderTagSummaryBox() {
      const det = document.getElementById('tag-summary-details');
      const body = document.getElementById('tag-summary-body');
      const lbl = document.getElementById('tag-summary-collapsed-lbl');
      if (!det || !body) return;

      const allTagsExist = (appData || []).some(r => /#[A-Za-z0-9ก-๙_]+/.test(String(r.note || '')));
      if (!allTagsExist) {
        det.style.display = 'none';
        return;
      }
      det.style.display = '';
      if (lbl) lbl.textContent = det.open ? 'ซ่อน ▴' : 'แตะเพื่อดู ▾';

      const sourceList = tagSummaryAllMonths
        ? (appData || [])
        : (appData || []).filter(r => getBillingCycleKeyForDate(r.date, appSettings) === selectedYM);

      const tagStats = {};
      sourceList.forEach(r => {
        const matches = String(r.note || '').match(/#[A-Za-z0-9ก-๙_]+/g);
        if (!matches) return;
        const uniqueInTx = Array.from(new Set(matches));
        uniqueInTx.forEach(t => {
          if (!tagStats[t]) tagStats[t] = { total: 0, count: 0 };
          tagStats[t].total += Number(r.amount || 0);
          tagStats[t].count += 1;
        });
      });

      const entries = Object.entries(tagStats).sort((a, b) => b[1].total - a[1].total);
      const maxTotal = entries.length > 0 ? Math.max(1, entries[0][1].total) : 1;

      let html =
        '<div style="display:flex; align-items:center; justify-content:space-between; gap:6px; margin-bottom:8px;">' +
          '<span style="font-size:10px; color:var(--text-muted);">แตะ #แท็ก เพื่อกรองรายการ</span>' +
          '<button type="button" class="btn-tag-scope" onclick="toggleTagSummaryScope()">' + (tagSummaryAllMonths ? '🌐 ทุกเดือน' : '📅 ' + formatYMLabel(selectedYM, false)) + '</button>' +
        '</div>';

      if (entries.length === 0) {
        html += '<div style="font-size:10.5px; color:var(--text-muted); padding:4px 0;">ยังไม่มี #แท็ก ในเดือนนี้ (กดปุ่มด้านบนเพื่อดูทุกเดือน)</div>';
      } else {
        html += '<div class="cat-list privacy-num">';
        entries.forEach(([tag, st]) => {
          const pct = Math.round((st.total / maxTotal) * 100);
          const isAct = activeHashtag && activeHashtag.toLowerCase() === tag.toLowerCase();
          html +=
            '<div class="cat-row clickable' + (isAct ? ' is-active-bank' : '') + '" data-tag="' + escapeHtml(tag) + '" onclick="toggleHashtagFilter(this.getAttribute(&quot;data-tag&quot;))">' +
              '<div class="cat-name">' + escapeHtml(tag) + ' <span style="color:var(--text-muted); font-weight:500;">(' + st.count + ')</span></div>' +
              '<div class="cat-bar-bg"><div class="cat-bar-fill" style="width:' + pct + '%; background:linear-gradient(90deg,#38BDF8,#818CF8);"></div></div>' +
              '<div class="cat-amt">฿' + Math.round(st.total).toLocaleString() + '</div>' +
            '</div>';
        });
        html += '</div>';
      }
      body.innerHTML = html;
    }

    let activeBadgeFilter = 'all';
    let lastBadgesComputed = null;

    function getBadgeRank(cnt) {
      if (cnt >= 30) return '👑 ตำนาน Slip OS';
      if (cnt >= 21) return '💎 เซียนการเงิน';
      if (cnt >= 13) return '🔥 โปรสายวางแผน';
      if (cnt >= 6) return '⚡ นักคุมงบฝึกหัด';
      return '🌱 มือใหม่หัดจด';
    }

    function computeBadgesState(ins) {
      const list = appData || [];
      const sets = appSettings || {};
      const budget = Number(sets.monthlyBudget || 0);
      const memCount = Object.keys(sets.merchantMemory || {}).length;
      const customCatCount = Array.isArray(sets.customCategories) ? sets.customCategories.length : 0;

      let manualCount = 0;
      let fxCount = 0;
      let tagCount = 0;
      let investCount = 0;
      let investTotal = 0;
      let smallTxCount = 0;
      let lateNightCount = 0;
      let earlyBirdCount = 0;
      let maxSingleTx = 0;
      let hasCash = false, hasSlip = false, hasCard = false;
      const distinctCats = new Set();
      const distinctDays = new Set();
      const distinctMonths = new Set();
      const distinctFx = new Set();
      const distinctTags = new Set();
      const monthTotals = {};
      const dayTotals = {};
      const merchantCounts = {};
      const currentYM = getBillingCycleKeyForDate(new Date(), sets);
      let curMonthTxCount = 0;
      let curMonthGeneralCount = 0;

      list.forEach(r => {
        const amt = Number(r.amount || 0);
        const note = String(r.note || '');
        const d = safeDate(r.date);
        const ymd = toLocalYMD(d);
        const ym = getBillingCycleKeyForDate(r.date, sets);
        distinctDays.add(ymd);
        distinctMonths.add(ym);

        if (r.channel === 'manual' || String(r.ref || '').startsWith('MANUAL-')) manualCount += 1;
        const fxMatches = note.match(/\\[([A-Z]{3})\\s+/g);
        if (fxMatches) {
          fxCount += 1;
          fxMatches.forEach(m => distinctFx.add(m.replace(/[\\[\\s]/g, '').toUpperCase()));
        }
        const tagMatches = note.match(/#[A-Za-z0-9ก-๙_]+/g);
        if (tagMatches) {
          tagCount += 1;
          tagMatches.forEach(t => distinctTags.add(t.toLowerCase()));
        }
        if (r.category === INVEST_CAT) {
          investCount += 1;
          investTotal += amt;
        } else if (r.category !== SELF_TRANSFER_CAT) {
          monthTotals[ym] = (monthTotals[ym] || 0) + amt;
          if (amt > 0) dayTotals[ymd] = (dayTotals[ymd] || 0) + amt;
        }

        if (amt > maxSingleTx) maxSingleTx = amt;
        if (amt > 0 && amt < 100) smallTxCount += 1;
        const hr = d.getHours();
        if (hr >= 21 || hr < 5) lateNightCount += 1;
        if (hr >= 5 && hr < 8) earlyBirdCount += 1;

        const recKey = String(r.receiver || '').trim().toLowerCase();
        if (recKey && recKey !== 'ไม่ทราบชื่อผู้รับ' && recKey !== 'ค่าใช้จ่ายทั่วไป') {
          merchantCounts[recKey] = (merchantCounts[recKey] || 0) + 1;
        }

        if (ym === currentYM) {
          curMonthTxCount += 1;
          if (normalizeCat(r.category) === '📦 ทั่วไป') curMonthGeneralCount += 1;
        }

        const bank = String(r.bank || '');
        if (r.channel === 'card' || bank.includes('💳')) hasCard = true;
        else if (bank.includes('💵')) hasCash = true;
        else hasSlip = true;

        if (r.category) distinctCats.add(normalizeCat(r.category));
      });

      const hasUnderBudgetPastMonth = budget > 0 && Object.entries(monthTotals).some(([ym, tot]) => ym < currentYM && tot > 0 && tot <= budget);
      const pastYms = Object.keys(monthTotals).filter(ym => ym < currentYM && monthTotals[ym] > 0).sort();
      let beatLastMonth = false;
      for (let i = 1; i < pastYms.length; i++) {
        if (monthTotals[pastYms[i]] < monthTotals[pastYms[i - 1]]) {
          beatLastMonth = true;
          break;
        }
      }
      const hasMinimalDay = Object.values(dayTotals).some(tot => tot > 0 && tot <= 100);
      const maxMerchantRepeat = Object.values(merchantCounts).reduce((m, v) => Math.max(m, v), 0);
      const isCleanCats = curMonthTxCount >= 10 && curMonthGeneralCount === 0;
      const hasPromptPay = Boolean(sets.promptPayId && String(sets.promptPayId).replace(/\D/g, '').length >= 9);
      const noSpendDays = ins ? Number(ins.noSpendDays || 0) : 0;
      const channelCount = (hasCash ? 1 : 0) + (hasSlip ? 1 : 0) + (hasCard ? 1 : 0);

      let usedExport = false;
      let usedPrivacyFlag = false;
      let usedQuickDup = false;
      try {
        usedExport = localStorage.getItem('sd_used_export') === '1';
        usedPrivacyFlag = localStorage.getItem('sd_used_privacy') === '1';
        usedQuickDup = localStorage.getItem('sd_used_quick_dup') === '1';
      } catch (e) {}
      const privacyNow = Boolean(sets.privacyMode) || (typeof isPrivacyBlurred !== 'undefined' && isPrivacyBlurred);
      if (privacyNow && !usedPrivacyFlag) {
        usedPrivacyFlag = true;
        try { localStorage.setItem('sd_used_privacy', '1'); } catch (e) {}
      }
      const usedPrivacy = usedPrivacyFlag || privacyNow;

      const defs = [
        { id: 'first_tx', ico: '🚀', title: 'ก้าวแรกสู่ระบบ', desc: 'บันทึกรายการแรกสำเร็จ', cur: Math.min(1, list.length), target: 1, tryAct: 'quick_add' },
        { id: 'manual_5', ico: '✏️', title: 'นักจดเงินสด', desc: 'จดรายการเอง (Quick Add) ครบ 5 ครั้ง', cur: Math.min(5, manualCount), target: 5, tryAct: 'quick_add' },
        { id: 'fx_travel', ico: '🌍', title: 'สายเที่ยวข้ามแดน', desc: 'จดหรือรูดบัตรสกุลต่างประเทศครั้งแรก', cur: Math.min(1, fxCount), target: 1, tryAct: 'quick_add_fx' },
        { id: 'first_tag', ico: '🏷️', title: 'นักจัดหมวด #แท็ก', desc: 'ติด #แท็ก ในหมายเหตุครั้งแรก', cur: Math.min(1, tagCount), target: 1, tryAct: 'quick_add' },
        { id: 'train_ai', ico: '🧠', title: 'เทรนระบบจำร้าน', desc: 'จำร้านค้า 3 ร้าน หรือเพิ่มหมวดเอง', cur: Math.min(3, memCount + customCatCount * 3), target: 3, tryAct: 'settings_general' },
        { id: 'safe_data', ico: '📤', title: 'สายเซฟข้อมูล', desc: 'ส่งออก CSV หรือเปิด Privacy Mode', cur: (usedExport || usedPrivacy) ? 1 : 0, target: 1, tryAct: 'settings_data' },

        { id: 'set_budget', ico: '🎯', title: 'ตั้งเป้าคุมงบ', desc: 'กำหนดงบประมาณรายเดือน', cur: budget > 0 ? 1 : 0, target: 1, tryAct: 'settings_general' },
        { id: 'nospend_3', ico: '🧘', title: 'No-Spend Day 3', desc: 'มีวันไม่เสียเงินอย่างน้อย 3 วันในรอบนี้', cur: Math.min(3, noSpendDays), target: 3, tryAct: 'insights' },
        { id: 'nospend_7', ico: '🛡️', title: 'สัปดาห์แห่งการประหยัด', desc: 'มีวันไม่เสียเงินครบ 7 วันในรอบนี้', cur: Math.min(7, noSpendDays), target: 7, tryAct: 'insights' },
        { id: 'under_budget', ico: '🏆', title: 'ปิดเดือนต่ำกว่างบ', desc: 'มีรอบเดือนก่อนที่ใช้ไม่เกินงบที่ตั้งไว้', cur: hasUnderBudgetPastMonth ? 1 : 0, target: 1, tryAct: 'settings_general' },
        { id: 'invest_1', ico: '📈', title: 'สายออม & ลงทุน', desc: 'บันทึกรายการหมวด 📈 ลงทุน', cur: Math.min(1, investCount), target: 1, tryAct: 'quick_add' },

        { id: 'small_10', ico: '☕', title: 'เก็บเล็กผสมน้อย', desc: 'บันทึกรายการต่ำกว่า ฿100 ครบ 10 ครั้ง', cur: Math.min(10, smallTxCount), target: 10 },
        { id: 'night_owl', ico: '🦉', title: 'นกฮูกสายช้อป', desc: 'มีรายการช่วงดึก 21:00–05:00 น.', cur: Math.min(1, lateNightCount), target: 1 },
        { id: 'omni_channel', ico: '🏦', title: 'เจ้าแห่งช่องทาง', desc: 'ใช้ครบทั้ง เงินสด + โอน + บัตรเครดิต', cur: channelCount, target: 3 },
        { id: 'cat_5', ico: '🍱', title: 'ใช้จ่ายหลากหลาย', desc: 'บันทึกครบ 5 หมวดหมู่ขึ้นไป', cur: Math.min(5, distinctCats.size), target: 5 },

        { id: 'days_7', ico: '📅', title: 'จดครบ 7 วัน', desc: 'มีรายการบันทึก 7 วันที่ไม่ซ้ำกัน', cur: Math.min(7, distinctDays.size), target: 7 },
        { id: 'months_3', ico: '🗓️', title: 'อยู่ด้วยกัน 3 เดือน', desc: 'มีประวัติรายการตั้งแต่ 3 เดือนขึ้นไป', cur: Math.min(3, distinctMonths.size), target: 3 },
        { id: 'tx_100', ico: '💯', title: 'คลังสลิป 100', desc: 'สะสมรายการในระบบครบ 100 รายการ', cur: Math.min(100, list.length), target: 100 },
        { id: 'tx_500', ico: '🔥', title: 'คลังสลิป 500', desc: 'สะสมรายการในระบบครบ 500 รายการ', cur: Math.min(500, list.length), target: 500 },

        { id: 'early_bird', ico: '🌅', title: 'นกตื่นเช้า', desc: 'มีรายการช่วง 05:00–08:00 น. ครบ 5 ครั้ง', cur: Math.min(5, earlyBirdCount), target: 5 },
        { id: 'minimal_day', ico: '🥗', title: 'วันมินิมอล', desc: 'มีวันที่ใช้จ่ายทั้งวัน (>0) ไม่เกิน ฿100', cur: hasMinimalDay ? 1 : 0, target: 1 },
        { id: 'loyal_fan', ico: '🔁', title: 'ลูกค้าประจำตัวจริง', desc: 'จ่ายร้านเดิมซ้ำตั้งแต่ 5 ครั้งขึ้นไป', cur: Math.min(5, maxMerchantRepeat), target: 5 },
        { id: 'clean_cats', ico: '🧹', title: 'จัดหมวดเป๊ะ 100%', desc: 'เดือนนี้มี ≥10 รายการและไม่มี 📦 ทั่วไปเลย', cur: isCleanCats ? 1 : 0, target: 1 },
        { id: 'big_ticket', ico: '💸', title: 'Big Ticket', desc: 'มีรายการเดียวที่ยอดตั้งแต่ ฿10,000 ขึ้นไป', cur: maxSingleTx >= 10000 ? 1 : 0, target: 1 },

        { id: 'beat_last_month', ico: '📉', title: 'ชนะเดือนที่แล้ว', desc: 'มีรอบเดือนก่อนที่ใช้จ่ายน้อยกว่าเดือนก่อนหน้า', cur: beatLastMonth ? 1 : 0, target: 1 },
        { id: 'invest_50k', ico: '💎', title: 'พอร์ตโตต่อเนื่อง', desc: 'สะสมหมวด 📈 ลงทุน ตั้งแต่ ฿50,000 ขึ้นไป', cur: Math.min(50000, Math.round(investTotal)), target: 50000, tryAct: 'quick_add' },
        { id: 'nospend_14', ico: '🧘', title: 'No-Spend 14 วัน', desc: 'มีวันไม่เสียเงินในรอบนี้ครบ 14 วัน', cur: Math.min(14, noSpendDays), target: 14, tryAct: 'insights' },
        { id: 'months_6', ico: '🗓️', title: 'อยู่ด้วยกัน 6 เดือน', desc: 'มีประวัติรายการกระจายครบ 6 เดือน', cur: Math.min(6, distinctMonths.size), target: 6 },
        { id: 'months_12', ico: '🎂', title: 'ครบรอบ 1 ปี', desc: 'มีประวัติรายการกระจายครบ 12 เดือน', cur: Math.min(12, distinctMonths.size), target: 12 },
        { id: 'tx_1000', ico: '🏛️', title: 'คลังสลิป 1,000', desc: 'สะสมรายการในระบบครบ 1,000 รายการ', cur: Math.min(1000, list.length), target: 1000 },

        { id: 'globe_trotter', ico: '✈️', title: 'นักสะสมสกุลเงิน', desc: 'บันทึกสกุลเงินต่างประเทศครบ 2 สกุลขึ้นไป', cur: Math.min(2, distinctFx.size), target: 2, tryAct: 'quick_add_fx' },
        { id: 'tag_collector', ico: '🏷️', title: 'เจ้าแห่ง #แท็ก', desc: 'สร้าง #แท็ก ไม่ซ้ำกันครบ 5 แท็ก', cur: Math.min(5, distinctTags.size), target: 5, tryAct: 'quick_add' },
        { id: 'promptpay_ready', ico: '📲', title: 'พร้อมรับเงิน', desc: 'ตั้งค่า PromptPay QR ของตัวเองเรียบร้อย', cur: hasPromptPay ? 1 : 0, target: 1, tryAct: 'settings_general' },
        { id: 'speed_dup', ico: '⚡', title: 'สายไวจดซ้ำ', desc: 'ลองใช้ฟีเจอร์จดซ้ำด่วนอย่างน้อย 1 ครั้ง', cur: usedQuickDup ? 1 : 0, target: 1, tryAct: 'quick_add' }
      ];

      const unlockedOthers = defs.filter(b => b.cur >= b.target).length;
      defs.push({
        id: 'legend_15', ico: '👑', title: 'Slip OS Legend',
        desc: 'ปลดล็อกเหรียญอื่นครบ 15 เหรียญขึ้นไป',
        cur: Math.min(15, unlockedOthers), target: 15
      });

      let isSupporter = false;
      try { isSupporter = localStorage.getItem('sd_supporter_v1') === '1'; } catch (e) {}
      defs.push({
        id: 'supporter_tip', ico: '💖', title: 'ผู้สนับสนุน Slip OS',
        desc: 'เลี้ยงกาแฟผู้พัฒนา เพื่อรับกรอบทองพิเศษ',
        cur: isSupporter ? 1 : 0, target: 1, tryAct: 'dev_tip'
      });

      const items = defs.map(b => ({ ...b, unlocked: b.cur >= b.target }));
      const unlockedCount = items.filter(b => b.unlocked).length;
      return { items, unlockedCount, totalCount: items.length, rank: getBadgeRank(unlockedCount), isSupporter, txCount: list.length };
    }

    let unlockBannerTimer = null;

    function showBadgeUnlockCelebration(badge, extraCount = 0) {
      const el = document.getElementById('badge-unlock-banner');
      if (!el || !badge) return;
      el.innerHTML =
        '<div class="unlock-ico">' + (badge.ico || '🏆') + '</div>' +
        '<div class="unlock-meta">' +
          '<div class="unlock-kicker">✨ ปลดล็อกเหรียญใหม่!' + (extraCount > 0 ? (' (+' + extraCount + ' เหรียญ)') : '') + '</div>' +
          '<div class="unlock-title">' + escapeHtml(badge.title || '') + '</div>' +
          '<div class="unlock-sub">' + escapeHtml(badge.desc || 'แตะเพื่อดูคอลเลกชันเหรียญ') + '</div>' +
        '</div>' +
        '<span class="unlock-spark">🎉</span>';
      el.classList.remove('show');
      void el.offsetWidth;
      el.classList.add('show');
      if (unlockBannerTimer) clearTimeout(unlockBannerTimer);
      unlockBannerTimer = setTimeout(() => {
        el.classList.remove('show');
      }, 3600);
    }

    function onUnlockBannerTap() {
      const el = document.getElementById('badge-unlock-banner');
      if (el) el.classList.remove('show');
      openBadgesModal();
    }

    function updateBadgesHud(ins) {
      const state = computeBadgesState(ins);
      lastBadgesComputed = state;
      const pill = document.getElementById('badge-count-pill');
      if (pill) pill.textContent = state.unlockedCount + '/' + state.totalCount;
      const stripRank = document.getElementById('badge-strip-rank');
      if (stripRank) stripRank.textContent = '• ' + state.rank;
      const stripEl = document.getElementById('badge-status-strip');
      if (stripEl) stripEl.classList.toggle('is-supporter', Boolean(state.isSupporter));
      if (document.body) document.body.classList.toggle('is-supporter', Boolean(state.isSupporter));

      try {
        const prevRaw = localStorage.getItem('sd_unlocked_badges_v1');
        const unlockedIds = state.items.filter(b => b.unlocked).map(b => b.id);
        if (!prevRaw) {
          localStorage.setItem('sd_unlocked_badges_v1', JSON.stringify(unlockedIds));
        } else {
          const prevSet = new Set(JSON.parse(prevRaw));
          const newly = state.items.filter(b => b.unlocked && !prevSet.has(b.id));
          if (newly.length > 0) {
            localStorage.setItem('sd_unlocked_badges_v1', JSON.stringify(unlockedIds));
            showBadgeUnlockCelebration(newly[0], newly.length - 1);
          }
        }
      } catch (e) {}

      const dlg = document.getElementById('badges-modal');
      if (dlg && dlg.open) renderBadgesModal();
    }

    function openBadgesModal() {
      if (!lastBadgesComputed) lastBadgesComputed = computeBadgesState(null);
      renderBadgesModal();
      openDialogById('badges-modal');
    }

    function setBadgeFilter(mode) {
      activeBadgeFilter = mode || 'all';
      ['all', 'unlocked', 'locked'].forEach(m => {
        const el = document.getElementById('bf-' + m);
        if (el) el.classList.toggle('active', activeBadgeFilter === m);
      });
      renderBadgesModal();
    }

    function tryBadgeAction(act) {
      closeDialogById('badges-modal');
      if (act === 'quick_add') {
        toggleQuickDrawer();
      } else if (act === 'quick_add_fx') {
        toggleQuickDrawer();
        setTimeout(() => {
          const curSel = document.getElementById('inp-currency');
          if (curSel && curSel.value === 'THB') {
            curSel.value = 'JPY';
            onQuickCurrencyChange();
          }
        }, 80);
      } else if (act === 'settings_general') {
        openSettingsModal('general', false);
      } else if (act === 'settings_data') {
        openSettingsModal('data', false);
      } else if (act === 'dev_tip') {
        openSettingsModal('about', false);
        setTimeout(() => {
          const det = document.getElementById('dev-tip-details');
          if (det) {
            det.open = true;
            if (typeof selectTipTier === 'function') selectTipTier(selectedTipTier);
            det.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, 80);
      } else if (act === 'insights') {
        const det = document.getElementById('insights-details');
        if (det) {
          det.open = true;
          det.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    }

    function dismissTipPrompt() {
      try { localStorage.setItem('sd_tip_prompt_dismissed_v1', '1'); } catch (e) {}
      const box = document.getElementById('badge-tip-prompt');
      if (box) box.classList.remove('show');
    }

    function renderBadgesModal() {
      const state = lastBadgesComputed || computeBadgesState(null);
      const rankCard = document.getElementById('badge-rank-card');
      const rankEl = document.getElementById('badge-rank-name');
      const scoreEl = document.getElementById('badge-rank-score');
      const fillEl = document.getElementById('badge-rank-fill');
      const tipBox = document.getElementById('badge-tip-prompt');
      const tipMsg = document.getElementById('badge-tip-msg');
      const gridEl = document.getElementById('badge-grid');
      const pct = Math.round((state.unlockedCount / state.totalCount) * 100);
      if (rankCard) rankCard.classList.toggle('is-supporter', Boolean(state.isSupporter));
      if (rankEl) rankEl.textContent = state.rank;
      if (scoreEl) scoreEl.textContent = state.unlockedCount + '/' + state.totalCount + ' เหรียญ (' + pct + '%)';
      if (fillEl) fillEl.style.width = pct + '%';

      if (tipBox && tipMsg) {
        let dismissed = false;
        try { dismissed = localStorage.getItem('sd_tip_prompt_dismissed_v1') === '1'; } catch (e) {}
        const isPeakHappy = (state.txCount >= 100) || (state.unlockedCount >= 8) || state.items.some(b => b.id === 'under_budget' && b.unlocked);
        if (!state.isSupporter && !dismissed && isPeakHappy) {
          tipMsg.innerHTML = state.txCount >= 100
            ? ('🎉 คุณสะสมครบ <b>' + state.txCount + ' รายการ</b>แล้ว! ประหยัดเวลาจดมือไปได้เพียบเลย ชอบ SlipDashboard ไหมครับ? เลี้ยงกาแฟทีมพัฒนาสักแก้วได้นะ ☕')
            : ('🔥 เก่งมาก! คุณปลดล็อกไปแล้ว <b>' + state.unlockedCount + ' เหรียญ</b> ชอบ SlipDashboard ไหมครับ? เลี้ยงกาแฟผู้พัฒนาเพื่อปลดล็อก<b>กรอบทอง</b>พิเศษได้นะ ☕');
          tipBox.classList.add('show');
        } else {
          tipBox.classList.remove('show');
        }
      }

      const allBtn = document.getElementById('bf-all');
      const unlBtn = document.getElementById('bf-unlocked');
      const lckBtn = document.getElementById('bf-locked');
      if (allBtn) allBtn.textContent = 'ทั้งหมด (' + state.totalCount + ')';
      if (unlBtn) unlBtn.textContent = 'ปลดแล้ว (' + state.unlockedCount + ')';
      if (lckBtn) lckBtn.textContent = 'ยังไม่ปลด (' + (state.totalCount - state.unlockedCount) + ')';

      if (!gridEl) return;
      const list = state.items.filter(b => {
        if (activeBadgeFilter === 'unlocked') return b.unlocked;
        if (activeBadgeFilter === 'locked') return !b.unlocked;
        return true;
      });

      if (list.length === 0) {
        gridEl.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:18px 0; font-size:11px; color:var(--text-muted);">ยังไม่มีเหรียญในหมวดนี้</div>';
        return;
      }

      gridEl.innerHTML = '';
      list.forEach((b, bIdx) => {
        const card = document.createElement('div');
        card.className = 'badge-card ' + (b.unlocked ? 'unlocked' : 'locked') + ' pop-in';
        if (bIdx < 12) card.style.animationDelay = (bIdx * 22) + 'ms';
        const bPct = Math.round((b.cur / Math.max(1, b.target)) * 100);

        let html =
          '<div>' +
            '<div class="badge-card-head">' +
              '<span class="badge-ico">' + b.ico + '</span>' +
              '<span class="badge-status-pill">' + (b.unlocked ? '✓ ปลดแล้ว' : (b.cur + '/' + b.target)) + '</span>' +
            '</div>' +
            '<div class="badge-title" style="margin-top:5px;">' + escapeHtml(b.title) + '</div>' +
            '<div class="badge-desc" style="margin-top:2px;">' + escapeHtml(b.desc) + '</div>' +
          '</div>' +
          '<div>' +
            '<div class="badge-prog-bar"><div class="badge-prog-fill" style="width:' + bPct + '%;"></div></div>';
        card.innerHTML = html;
        if (!b.unlocked && b.tryAct) {
          const tryBtn = document.createElement('button');
          tryBtn.type = 'button';
          tryBtn.className = 'badge-try-btn';
          tryBtn.textContent = 'ลองเลย →';
          tryBtn.onclick = () => tryBadgeAction(b.tryAct);
          card.querySelector('div:last-child').appendChild(tryBtn);
        }
        gridEl.appendChild(card);
      });
    }

    function escapeHtml(s) {
      return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function renderInsightsBox(ins) {
      const sumEl = document.getElementById('insights-collapsed-summary');
      const detEl = document.getElementById('insights-details');
      const bodyEl = document.getElementById('insights-body');
      if (!ins || !bodyEl) return;

      if (sumEl) {
        sumEl.textContent = (detEl && detEl.open) ? 'ซ่อน ▴' : 'แตะเพื่อดู ▾';
      }

      const firstDow = (ins.cycle.start.getDay() + 6) % 7; // Mon=0..Sun=6
      let hmCells = '';
      for (let pad = 0; pad < firstDow; pad++) {
        hmCells += '<div></div>';
      }
      ins.days.forEach(d => {
        const cls = d.isFuture ? 'lv-future' : ('lv-' + d.level);
        const isSel = (activeQuickFilter === 'DAY:' + d.ymd) ? ' active-day' : '';
        const title = d.ymd + ': ฿' + Math.round(d.total).toLocaleString();
        hmCells += '<button type="button" class="hm-cell ' + cls + isSel + '" title="' + title + '" data-ymd="' + d.ymd + '" onclick="selectHeatmapDay(this.getAttribute(&quot;data-ymd&quot;))">' + d.day + '</button>';
      });

      const isNextDisabled = (selectedYM >= getMaxNavYM());
      let dayBannerHtml = '';
      if (activeQuickFilter && activeQuickFilter.startsWith('DAY:')) {
        const selYmd = activeQuickFilter.slice(4);
        const dayObj = ins.days.find(d => d.ymd === selYmd);
        const dayTotal = dayObj ? dayObj.total : 0;
        const dayCount = appData.filter(r => toLocalYMD(safeDate(r.date)) === selYmd).length;
        dayBannerHtml =
          '<div id="insights-day-total-bar" style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 10px; margin-bottom:8px; border-radius:9px; background:rgba(56,189,248,0.12); border:1px solid rgba(56,189,248,0.32); font-size:11px;">' +
            '<span style="color:var(--text-primary); font-weight:700;">📅 ' + formatThaiShortDay(selYmd) + ' <span style="color:var(--text-muted); font-weight:500;">(' + dayCount + ' รายการ)</span></span>' +
            '<span class="privacy-num" style="color:#38BDF8; font-weight:800;">รวม ฿' + dayTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</span>' +
          '</div>';
      }
      bodyEl.innerHTML =
        '<div style="display:flex; align-items:center; justify-content:space-between; gap:6px; margin-bottom:8px;">' +
          '<div style="display:flex; align-items:center; gap:5px;">' +
            '<button type="button" class="btn-month-nav" style="width:22px; height:22px; font-size:12px;" aria-label="เดือนก่อนหน้า" onclick="shiftMonth(-1)">‹</button>' +
            '<span style="font-size:11px; font-weight:700; color:var(--text-primary);">📆 ' + formatYMLabel(selectedYM, false) + '</span>' +
            '<button type="button" class="btn-month-nav" style="width:22px; height:22px; font-size:12px;" aria-label="เดือนถัดไป" onclick="shiftMonth(1)"' + (isNextDisabled ? ' disabled' : '') + '>›</button>' +
          '</div>' +
          (activeQuickFilter && activeQuickFilter.startsWith('DAY:') ? '<button type="button" class="btn-jump-today" data-ymd="' + activeQuickFilter.slice(4) + '" onclick="selectHeatmapDay(this.getAttribute(&quot;data-ymd&quot;))">ล้างวัน ' + formatThaiShortDay(activeQuickFilter.slice(4)) + '</button>' : '<span style="font-size:9.5px; color:var(--text-muted);">No-Spend: ' + ins.noSpendDays + ' วัน • แตะวันกรอง</span>') +
        '</div>' +
        dayBannerHtml +
        '<div class="wk-grid" style="margin-top:0; margin-bottom:10px;">' +
          '<div class="wk-card"><div class="wk-lbl">💼 จันทร์–ศุกร์ (เฉลี่ย/วัน)</div><div class="wk-val privacy-num">฿' + ins.weekdayAvg.toLocaleString() + '</div></div>' +
          '<div class="wk-card"><div class="wk-lbl">🏖️ เสาร์–อาทิตย์ (เฉลี่ย/วัน)</div><div class="wk-val privacy-num">฿' + ins.weekendAvg.toLocaleString() + '</div></div>' +
        '</div>' +
        '<div class="hm-weekdays"><span>จ</span><span>อ</span><span>พ</span><span>พฤ</span><span>ศ</span><span>ส</span><span>อา</span></div>' +
        '<div class="hm-grid privacy-num">' + hmCells + '</div>';
    }

    function renderFilterChips() {
      const wrap = document.getElementById('filter-chips-scroll');
      if (!wrap) return;
      const items = ['ALL'].concat(getAllCategories()).concat(['CASH', 'SLIP', 'CARD']);
      const labelMap = { ALL: 'ทั้งหมด', CASH: '💵 เงินสด', SLIP: '📱 โอน', CARD: '💳 บัตร' };
      wrap.innerHTML = '';
      items.forEach(val => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chip' + (activeFilter === val ? ' active' : '');
        btn.textContent = labelMap[val] || val;
        btn.onclick = () => setFilter(val, btn);
        wrap.appendChild(btn);
      });
    }

    function renderCustomCategoriesManager() {
      const custom = (appSettings && Array.isArray(appSettings.customCategories)) ? appSettings.customCategories : [];
      const sumEl = document.getElementById('gen-sum-cats');
      if (sumEl) sumEl.textContent = custom.length + ' หมวด ▾';
      const listEl = document.getElementById('custom-cat-list');
      if (!listEl) return;
      listEl.innerHTML = '';
      if (custom.length === 0) {
        const emp = document.createElement('div');
        emp.style.fontSize = '10.5px';
        emp.style.color = 'var(--text-muted)';
        emp.textContent = 'ยังไม่มีหมวดหมู่ที่เพิ่มเอง';
        listEl.appendChild(emp);
        return;
      }
      custom.forEach(cat => {
        const row = document.createElement('div');
        row.className = 'mem-item';
        const txt = document.createElement('span');
        txt.className = 'mem-txt';
        txt.textContent = cat;
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-mem-del';
        delBtn.textContent = '✕ ลบ';
        delBtn.onclick = () => deleteCustomCategory(cat);
        row.appendChild(txt);
        row.appendChild(delBtn);
        listEl.appendChild(row);
      });
    }

    function addCustomCategory() {
      const inp = document.getElementById('inp-new-cat');
      if (!inp) return;
      const name = inp.value.trim().slice(0, 32);
      if (!name) { showAppToast('⚠️ กรุณาระบุชื่อหมวดหมู่'); return; }
      const custom = (appSettings && Array.isArray(appSettings.customCategories)) ? appSettings.customCategories : [];
      if (DEFAULT_CATEGORIES.includes(name) || custom.includes(name)) {
        showAppToast('⚠️ มีหมวดหมู่นี้อยู่แล้ว');
        return;
      }
      if (!appSettings.customCategories) appSettings.customCategories = [];
      appSettings.customCategories.push(name);
      inp.value = '';
      renderCustomCategoriesManager();
      initDrawerButtons();
      renderFilterChips();
      callAppAction('add_custom_category', { name: name });
    }

    function deleteCustomCategory(name) {
      if (!name || DEFAULT_CATEGORIES.includes(name)) {
        showAppToast('⚠️ หมวดหมู่พื้นฐานของระบบไม่สามารถลบได้');
        return;
      }
      appSettings.customCategories = (appSettings.customCategories || []).filter(c => c !== name);
      (appData || []).forEach(r => { if (r && r.category === name) r.category = '📦 ทั่วไป'; });
      if (activeFilter === name) activeFilter = 'ALL';
      renderCustomCategoriesManager();
      initDrawerButtons();
      renderFilterChips();
      render();
      callAppAction('delete_custom_category', { name: name });
    }

    window.onload = () => {
      initPrivacyBlur();
      initChartCollapse();
      initInsightsBox();
      renderFilterChips();
      setupViewportLock();
      setupDialogLightDismiss();
      setupForegroundAutoSync();
      initBreakdownCollapse();
      render();
      initDrawerButtons();
      if (AUTO_OPEN_QR) {
        openPromptPayModal();
      }
    };
  </script>
  <!-- Center Announcement Modal -->
  <div id="ann-modal-backdrop" class="ann-backdrop" role="dialog" aria-modal="true" aria-labelledby="ann-title">
    <div class="ann-card">
      <img id="ann-img" class="ann-img" src="" alt="Announcement Banner" style="display:none;" />
      <div class="ann-body">
        <div id="ann-date" class="ann-date"></div>
        <div id="ann-title" class="ann-title"></div>
        <div id="ann-msg" class="ann-msg"></div>
        <button type="button" id="ann-update-btn" class="ann-btn" style="display:none; margin-bottom:7px; background:linear-gradient(135deg,#10B981,#059669);" onclick="runUpdateFromAnnouncement()">⚡ อัปเดตเวอร์ชันทันที</button>
        <button type="button" id="ann-btn" class="ann-btn" onclick="closeAnnouncementModal()">รับทราบ</button>
        <button type="button" class="ann-btn-sub" onclick="acknowledgeAnnouncement()">ไม่แจ้งเตือนประกาศนี้อีก</button>
      </div>
    </div>
  </div>
</body>
</html>
  `;
}

await main();
