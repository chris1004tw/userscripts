'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { readUserScript, runUserScript } = require('./helpers/userscript-harness');

const SCRIPT_FILE = 'force-fonts-applegothic.user.js';
const TARGET_FONT = 'AppleGothic, AppleGothicSC, "Malgun Gothic", "Apple Monochrome Emoji Ind", "SF Pro Icons", "SF Pro Text", sans-serif';
const CODE_FONT = '"Cascadia Code", "Cascadia Mono", Consolas, "SF Mono", "JetBrains Mono", AppleGothic, AppleGothicSC, monospace';

/**
 * 建立只包含 CSS 注入、黑名單與選單 API 的 userscript 執行環境。
 *
 * @param {{ hostname?: string, blacklist?: string[], confirmResult?: boolean }} [options={}] 測試網址、初始黑名單與確認結果。
 * @returns {{ styles: string[], menus: Array<{ label: string, callback: Function }>, writes: Array<{ key: string, value: unknown }>, alerts: string[], run: () => void }} 可執行腳本並觀察外部副作用的測試環境。
 */
function createEnvironment(options = {}) {
  const hostname = options.hostname || 'example.com';
  let blacklist = [...(options.blacklist || [])];
  const styles = [];
  const menus = [];
  const writes = [];
  const alerts = [];
  const window = {};
  window.self = window;
  window.top = window;

  return {
    styles,
    menus,
    writes,
    alerts,
    run() {
      runUserScript(SCRIPT_FILE, {
        window,
        location: { hostname },
        GM_addStyle(css) {
          styles.push(css);
        },
        GM_getValue(key, fallback) {
          return key === 'blacklist' ? [...blacklist] : fallback;
        },
        GM_setValue(key, value) {
          const normalizedValue = Array.isArray(value) ? [...value] : value;
          writes.push({ key, value: normalizedValue });
          if (key === 'blacklist') blacklist = normalizedValue;
        },
        GM_registerMenuCommand(label, callback) {
          menus.push({ label, callback });
        },
        alert(message) {
          alerts.push(message);
        },
        confirm() {
          return options.confirmResult !== false;
        },
      });
    },
  };
}

test('Given 網站未停用，When 腳本啟動，Then 只需注入一份 CSS 即完成字體替換', () => {
  const environment = createEnvironment();

  assert.doesNotThrow(() => environment.run());
  assert.equal(environment.styles.length, 1);
  assert.equal(environment.menus.length, 3);
});

test('Given 網站位於黑名單，When 腳本啟動，Then 保留管理選單但不注入 CSS', () => {
  const environment = createEnvironment({ blacklist: ['example.com'] });

  environment.run();

  assert.equal(environment.styles.length, 0);
  assert.match(environment.menus[0].label, /啟用此網站/);
});

test('Given 多分頁可能修改黑名單，When 切換目前網站，Then callback 重新讀取並以 Set 去重', () => {
  const environment = createEnvironment({ blacklist: ['other.example', 'other.example'] });
  environment.run();

  environment.menus[0].callback();

  assert.deepEqual(environment.writes, [{
    key: 'blacklist',
    value: ['other.example', 'example.com'],
  }]);
  assert.match(environment.alerts[0], /重新整理後生效/);
});

test('Given 一般文字，When 產生 CSS，Then 優先使用 AppleGothic 並保留字型回退順序', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes(`font-family: ${TARGET_FONT} !important`));
  assert.ok(css.includes(`--qds-font-family-brand: ${TARGET_FONT} !important`));
  assert.doesNotMatch(css, /--qds-font-family-(?:monospace|system)\s*:/);
  assert.doesNotMatch(css, /font-family:\s*AppleGothicSC,\s*AppleGothic/);
});

test('Given 獨立 pre、行內程式碼與等寬工具 class，When 套用一般字型，Then 容器和巢狀文字都保留原字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];
  const exclusions = css.match(/html body \*:not\((.+)\):not\(input/)?.[1];
  const tree = exclusions?.match(/(:is\(.+?\)), \1 \*/)?.[1];
  assert.ok(tree, '一般文字應同時排除等寬元素及其後代');
  const roots = tree.slice(4, -1).split(', ');
  for (const selector of ['pre', 'code', 'kbd', 'samp', 'tt', '.mono', '.monospace',
    '.font-mono', '.font-monospace', '.text-mono', '.text-monospace']) {
    assert.ok(roots.includes(selector), `缺少等寬元素：${selector}`);
  }
  assert.doesNotMatch(css, /\[class\*="[^"]*mono/i);
  assert.doesNotMatch(css, /font-family:\s*"Cascadia Code"[^;]*!important/);
});

test('Given 行內等寬字型，When 套用一般字型，Then 只以字型宣告及可辨識的等寬名稱排除', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];
  const textRule = css.match(/([^{}]+)\{\s*font-family:\s*AppleGothic,/)?.[1];

  for (const property of ['font-family:', 'font:']) {
    assert.ok(textRule.includes(`[style^="${property}" i]`));
    assert.ok(textRule.includes(`[style*=";${property}" i]`));
    assert.ok(textRule.includes(`[style*=" ${property}" i]`));
    assert.ok(!textRule.includes(`[style*="${property}" i]`), '不能把 --code-font 等變數當作字型宣告');
  }
  for (const name of ['monospace', 'Consolas', 'Courier New', 'Fira Code', 'JetBrains Mono']) {
    assert.ok(textRule.includes(`[style*="${name}" i]`), `缺少行內字型：${name}`);
  }
  assert.doesNotMatch(textRule, /\[style\*="mono" i\]/);
});

test('Given GitHub 首頁共用 data-hpc 與 padding utility class，When 產生程式碼 CSS，Then 不得把版面容器改成等寬字體', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.doesNotMatch(css, /\[data-hpc="true"\]/);
  assert.doesNotMatch(css, /\[class\*="pl-"\]/);
  assert.doesNotMatch(css, /\[class\*="react-code"\]/);
  assert.doesNotMatch(css, /\[class\*="react-blob"\]/);
});

test('Given GitHub Code view，When 網頁指定字型，Then 只為最外層程式碼提供低優先序的等寬備援', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];
  const textRule = css.match(/([^{}]+)\{\s*font-family:\s*AppleGothic,/)?.[1];
  const fallback = css.match(/@layer\s*\{\s*([^{}]+)\{\s*font-family:\s*([^;]+);/);

  assert.ok(fallback, '備援不能蓋過網站未分層的字型宣告');
  assert.equal(fallback[2], CODE_FONT);
  assert.match(fallback[1], /^#read-only-cursor-text-area,/);
  const [targets, excluded] = fallback[1].split(':not(:where(');
  assert.ok(excluded?.includes(' *'), '巢狀程式碼應繼承外層字型');
  for (const selector of ['#read-only-cursor-text-area', '.react-code-lines', '.react-code-text',
    '.react-file-line', '.react-line-number', '.blob-code', '.blob-num']) {
    assert.ok(textRule.includes(selector), `一般文字不得覆寫 ${selector}`);
    assert.ok(targets.includes(selector), `缺少 GitHub 等寬備援：${selector}`);
  }
  assert.doesNotMatch(targets, /(?:^|[,(]\s*)(?:pre|code|kbd|samp|tt)\b/);
});


test('Given 淘寶 site-nav-icon 與常見 Icon class，When 產生排除 selector，Then 保留高召回率的 Icon Font', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes(', i,'));
  assert.ok(css.includes('[class~="icon" i]'));
  assert.ok(css.includes('[class^="fa-" i]'));
  assert.ok(css.includes('[class*=" fa-" i]'));
  assert.ok(css.includes('[class$="-icon" i]'));
  assert.ok(css.includes('[class*="-icon " i]'));
  assert.ok(css.includes('[class*="-icon-" i]'));
  assert.ok(css.includes('[data-icon]'));
});

test('Given 圖示只有套件的基本 class，When 顯示字元或繼承字型的偽元素，Then 排除完整 token 而非一般文字的相似名稱', () => {
  const environment = createEnvironment();
  environment.run();
  const exclusions = environment.styles[0].match(/html body \*:not\((.+)\):not\(input/)?.[1];

  for (const token of ['fa', 'fas', 'far', 'fab', 'bi', 'mdi', 'zmdi', 'pi', 'ti', 'bx',
    'material-icons-round', 'material-icons-sharp', 'material-icons-two-tone',
    'ph', 'ph-duotone', 'ph-fill', 'codicon', 'devicons', 'dashicons', 'genericon',
    'f7-icons', 'framework7-icons', 'lnr', 'typcn', 'lni', 'wi']) {
    assert.ok(exclusions.includes(`[class~="${token}" i]`), `未保留 ${token} 宿主的字型`);
    assert.ok(!exclusions.includes(`[class*="${token}" i]`), `不應比對 ${token} 子字串`);
  }
  assert.doesNotMatch(exclusions, /\[class\*="(?:icon|icons|font|symbol)" i\]/);
});

test('Given 圖示庫直接用圖示名稱套用字型，When 圖示不是第一個 class，Then 仍保留字型且不命中其他 token 的中段', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  for (const prefix of ['devicon-', 'icofont-', 'eicon-', 'cil-', 'cib-', 'la-']) {
    assert.ok(css.includes(`[class^="${prefix}" i]`));
    assert.ok(css.includes(`[class*=" ${prefix}" i]`));
    assert.ok(!css.includes(`[class*="${prefix}" i]`));
  }
});

test('Given 未帶圖示 class 的行內字型，When 排除已知字型與變體，Then 須同時有 font 或 font-family 宣告', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];
  const exclusions = css.match(/html body \*:not\((.+)\):not\(input/)?.[1];
  const icons = [...exclusions.matchAll(/:is\((\[style[^()]+)\):is\((.*?)\), /g)]
    .find(([, , names]) => names.includes('[style*="FontAwesome" i]'));

  assert.ok(icons, '字型名稱不能單獨排除只定義 CSS 變數或背景圖的元素');
  for (const property of ['font:', 'font-family:']) {
    assert.ok(icons[1].includes(`[style^="${property}" i]`));
    assert.ok(icons[1].includes(`[style*=" ${property}" i]`));
  }
  for (const name of ['Font Awesome', 'var(--fa-font-', 'Material Icons', 'Material Symbols',
    'Segoe Fluent Icons', 'FabricMDL2Icons', 'Glyphicons Halflings', 'bootstrap-icons',
    'remixicon', 'tabler-icons', 'Phosphor', 'primeicons', 'codicon', 'icomoon', 'iconfont']) {
    assert.ok(icons[2].includes(`[style*="${name}" i]`), `未保留行內 ${name}`);
  }
  assert.doesNotMatch(css, /\[style\*="(?:icon|icons|symbol|material|awesome|segoe)" i\]/i);
});

test('Given Schneider 商品與文件區的 se-icon 不共用 class，When 元件尚未初始化，Then 所有宿主都使用圖示字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.match(css, /:not\([^)]*, se-icon[,)]/);
  assert.match(css, /(?:^|\n)\s*se-icon\s*\{\s*font-family:\s*var\(--se-icon-font-family,\s*"se-icon"\);/);
});

test('Given Claude 等 SVG 圖示含文字節點，When 產生排除 selector，Then 保留 SVG 子樹原始字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('svg, svg *'));
});

test('Given 元素直接指定 Anthropicons 圖示字型，When 產生排除 selector，Then 保留頁面原始字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[style*="Anthropicons-Variable" i]'));
  assert.doesNotMatch(css, /\[style\*="Anthropicons" i\]/);
});
test('Given Claude 使用 data-cds Icon 元素承載 Anthropicons 字型，When 產生排除 selector，Then 保留圖示原始字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[data-cds="Icon"]'));
  assert.doesNotMatch(css, /\[data-cds\*="Icon"/);
});


test('Given 天貓價格以自訂字型解碼，When 產生排除 selector，Then 保留 c-price 容器及其子元素原始字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[class~="c-price" i]'));
  assert.ok(css.includes('[class~="c-price" i] *'));
});

test('Given Google Maps 使用 google-symbols 圖示字體，When 產生排除 selector，Then 保留 Google Symbols 字體', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[class~="google-symbols" i]'));
});

test('Given Google Workspace 使用 google-material-icons 圖示字體，When 產生排除 selector，Then 保留 Google Material Icons 字體', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[class~="google-material-icons" i]'));
});

test('Given Google Translate 使用 material-icons-extended 圖示字體，When 產生排除 selector，Then 保留 Material Icons Extended 字體', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[class~="material-icons-extended" i]'));
});

test('Given PVE Ext JS 標題列工具及其偽元素圖示，When 產生排除 selector，Then 整條工具結構保留原始字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[class~="x-tool" i]'));
  assert.ok(css.includes('[class~="x-tool-tool-el" i]'));
  assert.ok(css.includes('[class~="x-tool-img" i]'));
});

test('Given Agoda 以 ficon 與 PUA 偽元素顯示圖示，When 產生排除 selector，Then 保留 icons 字型', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[class~="ficon" i]'));
  assert.doesNotMatch(css, /\[class\*="ficon" i\]/);
});
test('Given Trip.com 飯店頁面的 smarticon、ic 與 hotel_desktop_trip- 圖示，When 產生排除 selector，Then 保留 Trip icon font', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes('[class~="smarticon" i]'));
  assert.ok(css.includes('[class~="ic" i]'));
  assert.ok(css.includes('[class~="hotel_desktop_trip-" i]'));
});


test('Given checkbox 與 radio，When 套用全域字體，Then 保留原生控制元件字體', () => {
  const environment = createEnvironment();
  environment.run();
  const css = environment.styles[0];

  assert.ok(css.includes(':not(input[type="checkbox"])'));
  assert.ok(css.includes(':not(input[type="radio"])'));
});

test('Given CSS 優先架構，When 檢查正式腳本，Then 不再掃描 DOM 或攔截 Canvas', () => {
  const source = readUserScript(SCRIPT_FILE);

  assert.doesNotMatch(source, /MutationObserver|CanvasRenderingContext2D/);
  assert.doesNotMatch(source, /querySelectorAll|requestAnimationFrame|getComputedStyle/);
  assert.doesNotMatch(source, /data-no-font|processElement|forceRescan/);
});
