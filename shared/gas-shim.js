/**
 * ============================================================
 * gas-shim.js：google.script.run 相容層（管院行政系統共用）
 * ============================================================
 *
 * 【用途】
 *   讓原本寫給 GAS HtmlService 的前端頁面，幾乎不改程式就能放在
 *   GitHub Pages 上執行，解決 Android 手機透過 LINE LIFF 開啟 GAS
 *   網頁時出現「很抱歉，目前無法開啟這個檔案」的問題。
 *
 * 【原理】
 *   攔截 google.script.run.函式名稱(參數) 的呼叫，改用 fetch 送到
 *   GAS 的 doPost，由 doPost 轉交給原本的後端函式執行。
 *
 * 【交接注意】
 *   1. 這裡的 google.script.run 是「模擬」的，並非真正的 GAS 環境。
 *   2. 真正的後端入口在各系統 GAS 專案中的 gas-api.gs（doPost）。
 *   3. 前端新增一個後端呼叫時，必須同步把函式名稱加入 GAS 端白名單。
 *
 * 【使用方式】在 HTML 的 <head> 中依序加入：
 *   <script>window.GAS_URL = '該系統 GAS 部署的 /exec 網址';</script>
 *   <script src="../shared/gas-shim.js"></script>
 *
 * 【已支援】
 *   google.script.run 的 withSuccessHandler / withFailureHandler /
 *   withUserObject、傳入 <form> 元素、google.script.url.getLocation、
 *   google.script.host.close（不做事）
 *
 * 【不支援】
 *   檔案上傳欄位（需改為先轉成 base64 字串再傳送）
 *
 * 【登入通行證（2026-11 新增，選用）】
 *   需要後台密碼的頁面可設定：
 *     window.gasAuthToken       字串或回傳字串的函式，會隨每次請求送到後端
 *     window.gasOnAuthRequired  後端回報 authRequired 時呼叫，用來顯示登入畫面
 *   沒設定這兩個變數的頁面，行為與舊版完全相同。
 * ============================================================
 */
(function () {
  'use strict';

  // 讀取各系統頁面事先設定的 GAS 網址
  var GAS_URL = window.GAS_URL;
  if (!GAS_URL) {
    console.error('[gas-shim] 尚未設定 window.GAS_URL，請在載入本檔案之前設定。');
  }

  // 單次請求的逾時時間（毫秒），GAS 冷啟動可能需要數秒，因此設定寬鬆
  var TIMEOUT_MS = 60000;

  /**
   * 將參數轉成可用 JSON 傳送的格式
   * 原生 google.script.run 允許直接傳 <form> 元素，這裡轉成一般物件
   * 同名欄位（例如多選核取方塊）會轉成陣列
   */
  function normalizeArg(arg) {
    if (typeof HTMLFormElement !== 'undefined' && arg instanceof HTMLFormElement) {
      var obj = {};
      new FormData(arg).forEach(function (value, key) {
        if (value instanceof File) {
          console.warn('[gas-shim] 表單欄位「' + key + '」為檔案，相容層不支援，已略過。');
          return;
        }
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          // 已存在同名欄位：轉為陣列保存
          obj[key] = [].concat(obj[key], value);
        } else {
          obj[key] = value;
        }
      });
      return obj;
    }
    return arg;
  }

  /**
   * 取得登入通行證（需要後台密碼的系統才會設定）
   * 頁面可設定 window.gasAuthToken 為字串，或回傳字串的函式；沒設定時送出空字串
   */
  function currentToken() {
    var t = window.gasAuthToken;
    try { if (typeof t === 'function') t = t(); } catch (e) { t = ''; }
    return typeof t === 'string' ? t : '';
  }

  /**
   * 實際送出請求到 GAS doPost
   * 使用 text/plain 是為了避免瀏覽器發出 CORS 預檢（GAS 不處理 OPTIONS）
   */
  /**
   * 頁面沒有成功載入 config.js 時（例如手機讀到舊的快取頁面），
   * 自動補載同資料夾的 config.js 一次，再繼續呼叫後端
   */
  var configLoading = null;
  function ensureConfig() {
    if (window.GAS_URL) return Promise.resolve();
    if (!configLoading) {
      configLoading = new Promise(function (resolve) {
        var s = document.createElement('script');
        s.src = './config.js?t=' + Date.now(); // 加時間參數，避開快取
        s.onload = s.onerror = function () { resolve(); };
        document.head.appendChild(s);
      });
    }
    return configLoading;
  }

  /**
   * 呼叫入口：沒有後端網址時先補載 config.js，再實際送出
   */
  function callGas(fnName, args) {
    var route = window.gasRoutes && window.gasRoutes[fnName];
    if (!(route && route.url) && !window.GAS_URL && !GAS_URL) {
      return ensureConfig().then(function () { return callGasNow(fnName, args); });
    }
    return callGasNow(fnName, args);
  }

  /**
   * 實際送出請求（原本的 callGas）
   */
  function callGasNow(fnName, args) {
    // 轉送設定：window.gasRoutes[函式名稱] = { url, fn, onCall, onData }
    // 用於把特定呼叫（例如後台登入）改送到其他 GAS 專案，並在成功後執行 onData
    var route = window.gasRoutes && window.gasRoutes[fnName];
    // 每次呼叫時重新讀取（config.js 載入順序或快取問題時，比較容易看出原因）
    var targetUrl = (route && route.url) || window.GAS_URL || GAS_URL;
    if (!targetUrl || !/^https:\/\/script\.google\.com\//.test(targetUrl)) {
      return Promise.reject(new Error('找不到後端網址：請確認同資料夾的 config.js 已上傳到 GitHub，且 GAS_URL 已填入 /exec 網址。'));
    }
    var targetFn = (route && route.fn) || fnName;
    if (route && typeof route.onCall === 'function') {
      try { route.onCall(args); } catch (e) {}
    }

    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS) : null;

    return fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ fn: targetFn, args: args.map(normalizeArg), token: currentToken() }),
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        if (!res.ok) throw new Error('伺服器回應錯誤（HTTP ' + res.status + '）');
        return res.text();
      })
      .then(function (text) {
        // GAS 發生配額或系統錯誤時會回傳 HTML，這裡統一轉成可讀訊息
        var result;
        try {
          result = JSON.parse(text);
        } catch (e) {
          throw new Error('後端回傳格式錯誤，可能是 GAS 部署設定或配額問題。');
        }
        if (!result.ok) {
          // 後端回報需要登入：交給頁面的登入處理（有設定 window.gasOnAuthRequired 才會呼叫）
          if (result.authRequired && typeof window.gasOnAuthRequired === 'function') {
            try { window.gasOnAuthRequired(result.error); } catch (e) {}
          }
          throw new Error(result.error || '後端執行失敗');
        }
        if (route && typeof route.onData === 'function') {
          try { route.onData(result.data); } catch (e) {}
        }
        return result.data;
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  /**
   * 建立可串接的呼叫器
   * 每次 withXxx() 都回傳新的呼叫器，行為與原生 API 相同
   */
  function createRunner(onSuccess, onFailure, userObject) {
    return new Proxy({}, {
      get: function (_, prop) {
        // 串接設定
        if (prop === 'withSuccessHandler') {
          return function (fn) { return createRunner(fn, onFailure, userObject); };
        }
        if (prop === 'withFailureHandler') {
          return function (fn) { return createRunner(onSuccess, fn, userObject); };
        }
        if (prop === 'withUserObject') {
          return function (obj) { return createRunner(onSuccess, onFailure, obj); };
        }
        // 避免被誤當成 Promise 或被除錯工具探查時觸發請求
        if (typeof prop !== 'string' || prop === 'then') return undefined;

        // 其餘屬性一律視為後端函式名稱
        return function () {
          var args = Array.prototype.slice.call(arguments);
          callGas(prop, args)
            .then(function (data) {
              if (onSuccess) onSuccess(data, userObject);
            })
            .catch(function (err) {
              if (err && err.name === 'AbortError') err = new Error('連線逾時，請稍後再試。');
              if (onFailure) {
                onFailure(err, userObject);
              } else {
                console.error('[gas-shim] 呼叫 ' + prop + ' 失敗：', err);
              }
            });
        };
      }
    });
  }

  // ---------- 掛到全域，讓原本的程式碼無感使用 ----------
  window.google = window.google || {};
  window.google.script = window.google.script || {};

  // 模擬 google.script.run
  window.google.script.run = createRunner(null, null, undefined);

  // 模擬 google.script.url.getLocation（讀取網址參數）
  window.google.script.url = {
    getLocation: function (callback) {
      var params = new URLSearchParams(window.location.search);
      var parameter = {};
      var parameters = {};
      params.forEach(function (value, key) {
        if (!(key in parameter)) parameter[key] = value; // 單一值：取第一個
        (parameters[key] = parameters[key] || []).push(value); // 多值：全部保留
      });
      callback({
        hash: window.location.hash.replace(/^#/, ''),
        parameter: parameter,
        parameters: parameters
      });
    }
  };

  // 模擬 google.script.host（外部頁面沒有對話框可關閉，保留空函式避免報錯）
  window.google.script.host = {
    close: function () {},
    setHeight: function () {},
    setWidth: function () {}
  };
})();

/**
 * ============================================================
 * 分頁圖示（2026-12-30 新增）
 * ============================================================
 * 所有頁面都會載入本檔案，所以圖示統一放在這裡，換圖只要改 ICON 一處。
 * 圖樣：深藍底、黃色「管」字，64×64 PNG 轉成 base64 文字。
 * 頁面如果自己寫了 <link rel="icon">，會保留頁面自己的圖示。
 * 與後端呼叫無關；這段失敗只會看不到圖示，不影響系統功能。
 */
(function () {
  'use strict';
  var ICON = 'data:image/png;base64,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';
  function setIcon() {
    try {
      if (document.querySelector('link[rel~="icon"]')) return;
      var link = document.createElement('link');
      link.rel = 'icon';
      link.type = 'image/png';
      link.href = ICON;
      document.head.appendChild(link);
    } catch (e) {}
  }
  // 等網頁標頭讀完再檢查，才知道頁面有沒有自己的圖示
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setIcon);
  else setIcon();
})();

/**
 * ============================================================
 * 捲軸位置固定保留，避免畫面左右頓動（2026-12-30 新增）
 * ============================================================
 * 原因：電腦版的捲軸會占約 15px 寬度。資料載入後內容變長、切換頁籤、
 *       打開側邊抽屜（背後頁面鎖住捲動）時，捲軸出現或消失，整頁就會左右位移。
 * 做法：用 scrollbar-gutter 讓瀏覽器一直保留捲軸的位置，寬度就不會改變。
 * 影響：手機的捲軸浮在畫面上、不占寬度，所以沒有差別。
 *       不支援的舊瀏覽器會忽略這個設定，維持原本行為。
 * 這段放在 <head> 立即執行，頁面第一次顯示前就會生效。
 */
(function () {
  'use strict';
  try {
    var style = document.createElement('style');
    style.id = 'stable-scrollbar';
    // html：整頁的捲軸；.drawer-v2 .body：報修、失物招領、電視牆共用的側邊抽屜
    style.textContent = 'html,.drawer-v2 .body{scrollbar-gutter:stable}';
    document.head.appendChild(style);
    // 整頁固定不捲動的頁面（例如教室看板 display.html）不需要保留，避免右側多一條空白
    document.addEventListener('DOMContentLoaded', function () {
      if (getComputedStyle(document.documentElement).overflowY === 'hidden') {
        document.documentElement.style.scrollbarGutter = 'auto';
      }
    });
  } catch (e) {}
})();
