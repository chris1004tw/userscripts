// ==UserScript==
// @name         替換字體為 AppleGothic
// @namespace    https://chris.taipei
// @version      0.4.20
// @description  將網頁一般文字改為 AppleGothic，保留程式碼、常見等寬文字與圖示的原始字體
// @author       chris1004tw
// @match        *://*/*
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @updateURL    https://github.com/chris1004tw/userscripts/raw/main/force-fonts-applegothic.user.js
// @downloadURL  https://github.com/chris1004tw/userscripts/raw/main/force-fonts-applegothic.user.js
// ==/UserScript==
// Co-authored with Claude Opus 4.6 Thinking
// Co-authored with GPT 6.3 Astra Ultra
// 維護索引：README.md「維護索引」

(function () {
    'use strict';

    const TARGET_FONT = 'AppleGothic, AppleGothicSC, "Malgun Gothic", "Apple Monochrome Emoji Ind", "SF Pro Icons", "SF Pro Text", sans-serif';
    const CODE_FONT = '"Cascadia Code", "Cascadia Mono", Consolas, "SF Mono", "JetBrains Mono", AppleGothic, AppleGothicSC, monospace';

    // CSS 無法直接以 computed font-family 判斷圖示字型；保留高召回率的圖示元素與已確認 class token。
    // Trip.com 飯店頁以 smarticon、ic 與 hotel_desktop_trip- 承載 PUA 偽元素圖示。
    const ICON_CLASS_TOKENS = Object.freeze([
        'icon', 'ficon', 'iconfont', 'icomoon', 'icofont', 'fontawesome', 'glyphicon',
        'material-icons', 'material-icons-extended', 'material-icons-outlined', 'material-icons-round',
        'material-icons-sharp', 'material-icons-two-tone', 'mdi', 'zmdi',
        'material-symbols-outlined', 'material-symbols-rounded', 'material-symbols-sharp',
        'google-material-icons', 'google-symbols', 'devsite-nav-toggle',
        // 基本 class 也能單獨承載字元，不一定另有 fa-* 等圖示名稱。
        'fa', 'fas', 'far', 'fal', 'fad', 'fab', 'fat', 'fass', 'fasr',
        'ph', 'ph-thin', 'ph-light', 'ph-bold', 'ph-fill', 'ph-duotone',
        'bi', 'bx', 'pi', 'ti', 'wi', 'fi', 'fe', 'lnr', 'lni', 'typcn',
        'codicon', 'devicons', 'octicon', 'mega-octicon', 'dashicons', 'genericon',
        'feather', 'ion', 'ionicon', 'ionicons', 'themify', 'anticon', 'boxicon',
        'f7-icons', 'framework7-icons', 'ottd', 'smarticon', 'ic', 'hotel_desktop_trip-',
        'global-iconfont', 'woo-font', 'x-tool', 'x-tool-tool-el', 'x-tool-img'
    ]);
    const ICON_CLASS_PREFIXES = Object.freeze([
        'fa-', 'fas-', 'far-', 'fal-', 'fad-', 'fab-', 'bi-', 'ri-', 'mdi-', 'mi-',
        'oi-', 'ti-', 'si-', 'gi-', 'ai-', 'di-', 'fi-', 'hi-', 'pi-', 'vi-', 'wi-',
        'ci-', 'bx-', 'bxs-', 'bxl-', 'pe-7s-', 'la-', 'devicon-', 'icofont-', 'eicon-', 'cil-', 'cib-'
    ]);

    // 天貓以自訂字型把隨機漢字碼位映射為價格數字；必須保留其原始 font-family 才能正確解碼。
    const PRESERVED_FONT_CLASS_TOKENS = Object.freeze(['c-price']);

    /**
     * 將需保留頁面原始字型的完整 class token 轉為不分大小寫的 CSS selector。
     *
     * @param {string} token 要排除全域字型覆寫的完整 class token。
     * @returns {string} 使用 `~=` 比對單一 class token 的 selector；不會產生副作用。
     */
    function createClassTokenSelector(token) {
        return `[class~="${token}" i]`;
    }

    /**
     * 將 Icon class prefix 轉為首個與後續 class token 的兩個 CSS selector。
     *
     * @param {string} prefix 要排除的 class token 前綴。
     * @returns {string[]} 分別涵蓋 class 屬性開頭與空白後 token 的 selector；不會產生副作用。
     */
    function createClassPrefixSelectors(prefix) {
        return [`[class^="${prefix}" i]`, `[class*=" ${prefix}" i]`];
    }

    // 限定宣告開頭，避免把 --code-font: monospace 這類自訂屬性當成整頁的字型。
    const INLINE_FONT_PROPERTIES = ['font-family:', 'font:'].flatMap(property => [
        `[style^="${property}" i]`, `[style*=";${property}" i]`, `[style*=" ${property}" i]`
    ]).join(', ');

    /**
     * 將行內字型宣告與可辨識的字型名稱組合為同一個元素的排除條件。
     *
     * @param {string[]} names 字型名稱、各版本共用的名稱片段或專用字型變數。
     * @returns {string} 同時符合宣告與名稱的 CSS selector；不掃描網頁。
     */
    function createInlineFontSelector(names) {
        const families = names.map(name => `[style*="${name}" i]`).join(', ');
        return `:is(${INLINE_FONT_PROPERTIES}):is(${families})`;
    }

    // 使用各套件共用的字型名稱片段涵蓋版本與字重，不以 icon、symbols 等一般字串排除。
    const INLINE_ICON_FONT = createInlineFontSelector([
        'FontAwesome', 'Font Awesome', 'var(--fa-font-', 'Line Awesome', 'Glyphicons Halflings', 'bootstrap-icons',
        'Material Icons', 'Material Symbols', 'Material Design Icons', 'Material-Design-Iconic-Font',
        'Google Symbols', 'Luminous Symbols', 'Segoe Fluent Icons', 'Segoe MDL2 Assets',
        'FluentSystemIcons-', 'FabricMDL2Icons', 'codicon', 'Octicons', 'devicon', 'CoreUI-Icons-',
        'Phosphor', 'remixicon', 'tabler-icons', 'primeicons', 'boxicons', 'Ionicons', 'Framework7 Icons',
        'icomoon', 'iconfont', 'IcoFont', 'fontello', 'fontisto', 'dashicons', 'Genericons', 'eicons',
        'feathericon', 'lucide', 'themify', 'typicons', 'lineicons', 'Linearicons-Free', 'simple-line-icons',
        'foundation-icons', 'map-icons', 'weathericons', 'Pe-icon-7-stroke', 'uicons-',
        'anticon', 'element-icons', 'vant-icon', 'crn_font_ttd_mini_page', 'crn_font_ttd_product_sku_trip'
    ]);
    const SE_PRODUCT_ICON = 'se-icon';
    const ICON_SELECTORS = Object.freeze([
        // 多數 Icon Font 使用 <i> 或在該元素的偽元素上繪製；保留整個元素以避免誤套一般字型。
        'i',
        SE_PRODUCT_ICON,
        '[data-icon]',
        // Claude 的 Anthropicons glyph 使用 data-cds="Icon"，不是 inline font-family。
        '[data-cds="Icon"]',
        INLINE_ICON_FONT,
        '[style*="Anthropicons-Variable" i]',
        // Google Workspace 說明中心的篩選器清除圖示沒有 material-icons class。
        '.devsite-book-nav-filter .filter-clear-button',
        // Gemini 搜尋元件內的裝飾圖示；不依賴生成 class 或介面語言。
        '[data-search_modal-island-root] button[aria-haspopup="dialog"] > span[aria-hidden="true"]',
        '[class^="icon-" i]',
        '[class*=" icon-" i]',
        '[class$="-icon" i]',
        '[class*="-icon " i]',
        '[class*="-icon-" i]',
        ...ICON_CLASS_TOKENS.map(createClassTokenSelector),
        ...ICON_CLASS_PREFIXES.flatMap(createClassPrefixSelectors)
    ]);
    const GITHUB_CODE_INPUT = '#read-only-cursor-text-area';
    const GITHUB_CODE_BLOCK = ':is(.react-code-lines, .react-code-text, .react-file-line, .react-line-number, .blob-code, .blob-num)';
    const INLINE_MONOSPACE_FONT = createInlineFontSelector([
        'monospace', 'var(--font-mono)', 'Consolas', 'Courier New', 'Menlo', 'Monaco', 'Lucida Console',
        'Cascadia Code', 'Cascadia Mono', 'Fira Code', 'JetBrains Mono', 'Source Code Pro',
        'SF Mono', 'SFMono-Regular', 'Roboto Mono', 'IBM Plex Mono'
    ]);
    const MONOSPACE_ROOT = `:is(${[
        'pre', 'code', 'kbd', 'samp', 'tt',
        '.mono', '.monospace', '.font-mono', '.font-monospace', '.text-mono', '.text-monospace',
        GITHUB_CODE_INPUT, GITHUB_CODE_BLOCK,
        INLINE_MONOSPACE_FONT
    ].join(', ')})`;
    // 只排除容器仍會讓語法上色的 span 被一般字型覆寫。
    const MONOSPACE_TREE = `${MONOSPACE_ROOT}, ${MONOSPACE_ROOT} *`;
    const PRESERVED_FONT_SELECTORS = Object.freeze([
        // SVG 圖示可能以文字節點搭配頁面原始字型繪製；保留整棵圖形子樹。
        'svg',
        'svg *',
        // xterm 的繪製與字格量測必須使用同一字型；保留整棵子樹，不另指定等寬字型。
        '.xterm',
        '.xterm *',
        ...ICON_SELECTORS,
        MONOSPACE_TREE,
        ...PRESERVED_FONT_CLASS_TOKENS.map(createClassTokenSelector),
        // 天貓價格的自訂字型常掛在容器上；其子元素也必須沿用原始字型。
        ...PRESERVED_FONT_CLASS_TOKENS.map(token => `${createClassTokenSelector(token)} *`)
    ]);
    const PRESERVED_FONT_NOT_SELECTOR = `:not(${PRESERVED_FONT_SELECTORS.join(', ')})`;
    const NATIVE_CONTROL_NOT_SELECTOR = ':not(input[type="checkbox"]):not(input[type="radio"])';
    const TEXT_SELECTOR = `:where(html body *${PRESERVED_FONT_NOT_SELECTOR}${NATIVE_CONTROL_NOT_SELECTOR})`;

    /**
     * 建立一般文字、程式碼及需保留頁面原始字型的排除規則。
     *
     * @returns {string} 可直接交給 GM_addStyle 的完整 CSS；不讀取或修改 DOM。
     */
    function buildStyles() {
        return `
            @font-face { font-family: 'AppleGothic'; src: local('AppleGothic'); }
            @font-face { font-family: 'AppleGothicSC'; src: local('AppleGothicSC'); }
            /* AppleGothic 的 cmap 可能宣告卻缺少韓文字形，以相同 family 的 unicode-range 修正回退。 */
            @font-face {
                font-family: 'AppleGothic';
                src: local('Malgun Gothic');
                unicode-range: U+1100-11FF, U+3130-318F, U+A960-A97F, U+AC00-D7AF, U+D7B0-D7FF;
            }

            :is(html, body):not(:where(${MONOSPACE_TREE})),
            ${TEXT_SELECTOR} {
                font-family: ${TARGET_FONT} !important;
            }

            /* QDS 在平台容器組合字型速記；在同一層換掉品牌字型，Shadow DOM 才會繼承新值。 */
            body:is(.qds-platform-desktop, .qds-platform-mobile) {
                --qds-font-family-brand: ${TARGET_FONT} !important;
            }

            /* 商品頁可能先顯示 ligature 才初始化 se-icon；此時宿主不能繼承一般文字字型。 */
            ${SE_PRODUCT_ICON} {
                font-family: var(--se-icon-font-family, "se-icon");
            }

            /* GitHub 缺少字型宣告時才提供備援；巢狀行號與文字沿用外層字型。 */
            @layer {
                ${GITHUB_CODE_INPUT},
                ${GITHUB_CODE_BLOCK}:not(:where(${MONOSPACE_ROOT} *)) {
                    font-family: ${CODE_FONT};
                }
            }
        `;
    }

    /**
     * 註冊目前網站切換、查看及清空黑名單選單。
     *
     * @param {string} currentHost 目前頁面的 hostname。
     * @param {boolean} isEnabled 目前網站是否啟用字體替換。
     * @returns {void} 會註冊三個 Tampermonkey 選單；callback 可能更新儲存值並顯示提示。
     */
    function registerMenuCommands(currentHost, isEnabled) {
        GM_registerMenuCommand(isEnabled ? '停用此網站' : '啟用此網站', () => {
            // 執行時重新讀取，避免其他分頁更新後沿用過期快照。
            const latestBlacklist = new Set(GM_getValue('blacklist', []));
            if (isEnabled) {
                latestBlacklist.add(currentHost);
                GM_setValue('blacklist', Array.from(latestBlacklist));
                alert(`已將 ${currentHost} 加入黑名單，重新整理後生效`);
            } else {
                latestBlacklist.delete(currentHost);
                GM_setValue('blacklist', Array.from(latestBlacklist));
                alert(`已將 ${currentHost} 從黑名單移除，重新整理後生效`);
            }
        });

        GM_registerMenuCommand('查看黑名單', () => {
            const list = Array.from(new Set(GM_getValue('blacklist', [])));
            alert(list.length ? `黑名單：\n${list.join('\n')}` : '黑名單是空的');
        });

        GM_registerMenuCommand('清空黑名單', () => {
            if (!confirm('確定要清空黑名單嗎？')) return;
            GM_setValue('blacklist', []);
            alert('黑名單已清空，重新整理後生效');
        });
    }

    /**
     * 依目前 hostname 初始化選單與 CSS 字體規則。
     *
     * @returns {void} 主框架會註冊選單；未列入黑名單的所有框架會注入一份 CSS。
     */
    function init() {
        const currentHost = location.hostname;
        const blacklist = new Set(GM_getValue('blacklist', []));
        const isEnabled = !blacklist.has(currentHost);

        if (window.self === window.top) {
            registerMenuCommands(currentHost, isEnabled);
        }
        if (isEnabled) {
            GM_addStyle(buildStyles());
        }
    }

    init();
})();
