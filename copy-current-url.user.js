// ==UserScript==
// @name         複製當前網址
// @namespace    https://chris.taipei
// @version      0.4.9
// @description  按下 Ctrl+Shift+C 複製當前網址（X/Twitter、Amazon 各國商城、PChome、Shopee 與 Yahoo 新聞網址轉換）
// @author       chris1004tw
// @match        *://*/*
// @noframes
// @grant        GM_setClipboard
// @run-at       document-end
// @updateURL    https://github.com/chris1004tw/userscripts/raw/main/copy-current-url.user.js
// @downloadURL  https://github.com/chris1004tw/userscripts/raw/main/copy-current-url.user.js
// ==/UserScript==
// Co-authored with Claude Opus 4.6 Thinking
// Co-authored with ChatGPT 5.6 Sol Ultra
// 維護索引：README.md「維護索引」
// Shopee 短網址轉換參考自 https://github.com/gnehs/userscripts
// PChome 短網址服務由 https://p.pancake.tw/ 提供
// X/Twitter 短網址服務由 https://fxtwitter.com/ 提供

(function () {
    'use strict';

    const NOTIFICATION_DURATION = 2000;

    // 只在主框架執行，避免 iframe 內重複顯示通知
    try {
        if (window.self !== window.top) return;
    } catch {
        // 跨域 iframe 中存取 window.top 可能拋出 SecurityError，視為 iframe 跳過
        return;
    }

    /**
     * 等待 document.body 建立，最長等待五秒以避免 Promise 永久 pending。
     *
     * @returns {Promise<void>} body 出現或逾時後完成的 Promise。
     * 副作用：等待期間建立暫時的 MutationObserver 與 timeout，完成時會自行清理。
     */
    function waitForBody() {
        return new Promise((resolve) => {
            if (document.body) {
                resolve();
                return;
            }
            let timeoutId;
            const observer = new MutationObserver(() => {
                if (document.body) {
                    clearTimeout(timeoutId);
                    observer.disconnect();
                    resolve();
                }
            });
            observer.observe(document.documentElement, { childList: true });

            timeoutId = setTimeout(() => {
                observer.disconnect();
                resolve();
            }, 5000);
        });
    }

    /**
     * 確保複製通知所需的動畫樣式只注入一次。
     *
     * @returns {void} 無回傳值。
     * 副作用：樣式不存在時會在 head 或 documentElement 新增 style 元素。
     */
    function ensureStyleExists() {
        if (document.getElementById('copy-url-notification-style')) {
            return;
        }
        const style = document.createElement('style');
        style.id = 'copy-url-notification-style';
        style.textContent = `
            @keyframes copyUrlFadeInOut {
                0% { opacity: 0; transform: translateY(-10px); }
                15% { opacity: 1; transform: translateY(0); }
                85% { opacity: 1; transform: translateY(0); }
                100% { opacity: 0; transform: translateY(-10px); }
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    /**
     * 在頁面右上角顯示複製結果，通知到期後自動移除。
     *
     * @param {string} url 要顯示的已複製網址。
     * @param {string} [title='已複製網址！'] 通知標題。
     * @returns {Promise<void>} 通知完成建立後結束；顯示失敗會被攔截。
     * 副作用：可能注入樣式、建立通知元素、排程移除 timeout，失敗時輸出警告。
     */
    async function showNotification(url, title = '已複製網址！') {
        try {
            await waitForBody();
            ensureStyleExists();

            const notification = document.createElement('div');

            // 使用 DOM API 而非 innerHTML，避免 Trusted Types CSP 問題
            const titleDiv = document.createElement('div');
            titleDiv.textContent = title;
            titleDiv.style.cssText = 'font-weight: bold; margin-bottom: 4px;';

            const urlDiv = document.createElement('div');
            urlDiv.textContent = url;
            urlDiv.style.cssText = 'font-size: 12px; opacity: 0.8; word-break: break-all;';

            notification.appendChild(titleDiv);
            notification.appendChild(urlDiv);
            notification.style.cssText = `
                position: fixed !important;
                top: 20px !important;
                right: 20px !important;
                background-color: #000 !important;
                color: #fff !important;
                padding: 12px 20px !important;
                border-radius: 8px !important;
                z-index: 2147483647 !important;
                font-size: 14px !important;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif !important;
                box-shadow: 0 4px 12px rgba(0,0,0,0.3) !important;
                animation: copyUrlFadeInOut ${NOTIFICATION_DURATION / 1000}s ease-in-out !important;
                max-width: 400px !important;
                pointer-events: none !important;
            `;

            document.body.appendChild(notification);
            setTimeout(() => {
                if (notification.parentNode) {
                    notification.remove();
                }
            }, NOTIFICATION_DURATION);
        } catch (err) {
            // 通知顯示失敗不影響複製功能
            console.warn('[Copy URL] 通知顯示失敗:', err);
        }
    }

    /**
     * 判斷目前頁面是否為支援的 X/Twitter 主機。
     *
     * @returns {boolean} 位於 x.com 或 twitter.com（含 www）時回傳 true。
     * 此函式只讀取 location，無副作用。
     */
    function isXTwitter() {
        const host = window.location.hostname;
        return host === 'x.com' || host === 'twitter.com' ||
            host === 'www.x.com' || host === 'www.twitter.com';
    }

    /**
     * 將 X/Twitter 網址的主機轉換為 fxTwitter。
     * 嵌入修復服務由 https://fxtwitter.com/ 提供。
     *
     * @param {string} url 原始 X/Twitter 網址。
     * @returns {string} 協定與主機正規化為 https://fxtwitter.com 且移除原連接埠的網址。
     * @throws {TypeError} 傳入無法由 URL API 解析的字串時拋出。
     * 此函式無副作用。
     */
    function convertToFxTwitter(url) {
        const parsed = new URL(url);

        // 直接修改 URL 欄位，避免字串替換誤保留原站的非標準連接埠。
        parsed.protocol = 'https:';
        parsed.hostname = 'fxtwitter.com';
        parsed.port = '';
        return parsed.href;
    }

    // 僅接受商城主網域及 www，不以任意國碼或子網域推測商城。
    const AMAZON_STORES = [
        'amazon.com', 'amazon.ca', 'amazon.com.mx', 'amazon.com.br',
        'amazon.co.uk', 'amazon.ie', 'amazon.de', 'amazon.fr', 'amazon.es', 'amazon.it',
        'amazon.nl', 'amazon.com.be', 'amazon.pl', 'amazon.se', 'amazon.com.tr',
        'amazon.ae', 'amazon.sa', 'amazon.eg', 'amazon.co.za',
        'amazon.in', 'amazon.co.jp', 'amazon.sg', 'amazon.com.au',
    ];

    /**
     * 將 Amazon 商品網址簡化為原商城的十碼 ASIN 短網址。
     *
     * @param {string} url 原始 Amazon 網址。
     * @param {string} store 已確認的商城主網域，不含 www。
     * @returns {string} 商品頁回傳原商城的 /dp/ASIN 網址，否則回傳原網址。
     * @throws {TypeError} 傳入無法由 URL API 解析的字串時拋出。
     * 此函式無副作用。
     */
    function convertToAmazonShort(url, store) {
        const parsed = new URL(url);
        const match = parsed.pathname.match(
            /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/i
        );

        return match
            ? `https://www.${store}/dp/${match[1].toUpperCase()}`
            : url;
    }

    /**
     * 判斷目前頁面是否為台灣 Shopee。
     *
     * @returns {boolean} hostname 為 shopee.tw 時回傳 true。
     * 此函式只讀取 location，無副作用。
     */
    function isShopee() {
        return window.location.hostname === 'shopee.tw';
    }

    /**
     * 將 Shopee 商品網址轉換為穩定的 product 路徑短網址。
     * 轉換規則參考自 https://github.com/gnehs/userscripts。
     *
     * @param {string} url 原始 Shopee 網址。
     * @returns {string} 數字商品 ID 路徑回傳無 query 與 fragment 的標準短網址，否則回傳原網址。
     * @throws {TypeError} 傳入無法由 URL API 解析的字串時拋出。
     * 此函式無副作用。
     */
    function convertToShopeeShort(url) {
        const parsed = new URL(url);

        // 同時支援商品名稱-i.shopId.itemId 與既有 product/shopId/itemId 路徑；
        // ID 限定為數字，避免將外觀相似的一般頁面誤判為商品頁。
        const match = parsed.pathname.match(
            /(?:^|[-/])i\.(\d+)\.(\d+)\/?$/
        ) || parsed.pathname.match(
            /^\/product\/(\d+)\/(\d+)\/?$/
        );

        return match
            ? `https://shopee.tw/product/${match[1]}/${match[2]}`
            : url;
    }

    /**
     * 判斷目前頁面是否為 PChome 24h。
     *
     * @returns {boolean} hostname 為 24h.pchome.com.tw 時回傳 true。
     * 此函式只讀取 location，無副作用。
     */
    function isPChome24h() {
        return window.location.hostname === '24h.pchome.com.tw';
    }

    /**
     * 將 PChome 24h 商品網址轉換為 Pancake 短網址。
     * 短網址服務由 https://p.pancake.tw/ 提供。
     *
     * @param {string} url 原始 PChome 網址。
     * @returns {string} 商品頁回傳 Pancake 網址，其他頁面回傳原網址。
     * 此函式無副作用。
     */
    function convertToPancake(url) {
        // 只處理商品頁面 /prod/xxx
        const match = url.match(/^https?:\/\/24h\.pchome\.com\.tw(\/prod\/[^?#]+)/);
        if (match) {
            return 'https://p.pancake.tw' + match[1];
        }
        // 非商品頁面，回傳原網址
        return url;
    }

    /**
     * 從台灣 Yahoo 新聞文章頂端分享按鈕取得官方分享網址。
     *
     * @param {string} url 原始文章網址。
     * @returns {string} 唯一有效 UUID 的分享網址；缺少或衝突時保留原網址。
     * 此函式只讀取目前 DOM，不點擊按鈕或發出請求。
     */
    function convertToYahooShare(url) {
        let articleId = '';
        for (const button of document.querySelectorAll('button[aria-label="share-link"][data-ylk]')) {
            const data = button.getAttribute('data-ylk');
            if (!/(?:^|;)sec:social-share(?:;|$)/.test(data) ||
                !/(?:^|;)subsec:article-top(?:;|$)/.test(data)) continue;
            const match = data.match(/(?:^|;)g:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:;|$)/i);
            if (!match) return url;
            const id = match[1].toLowerCase();
            if (articleId && articleId !== id) return url;
            articleId = id;
        }
        return articleId ? `https://tw.news.yahoo.com/share/${articleId}` : url;
    }

    /**
     * 依目前網站轉換網址後寫入剪貼簿，並顯示結果通知。
     *
     * @returns {void} 無回傳值。
     * 副作用：呼叫 GM_setClipboard，並非同步建立頁面通知。
     */
    function copyCurrentUrl() {
        // 從目前文件即時讀取，避免依賴 userscript window 的 Location 包裝。
        let url = document.URL;
        const domain = window.location.hostname.replace(/^www\./, '');
        let notificationTitle = '已複製網址！';

        if (isXTwitter()) {
            url = convertToFxTwitter(url);
            notificationTitle = '已複製 fxTwitter 網址！';
        } else if (AMAZON_STORES.includes(domain)) {
            const shortUrl = convertToAmazonShort(url, domain);
            if (shortUrl !== url) {
                url = shortUrl;
                notificationTitle = '已複製 Amazon 短網址！';
            }
        } else if (isShopee()) {
            const shortUrl = convertToShopeeShort(url);
            if (shortUrl !== url) {
                url = shortUrl;
                notificationTitle = '已複製 Shopee 短網址！';
            }
        } else if (isPChome24h()) {
            const shortUrl = convertToPancake(url);
            if (shortUrl !== url) {
                url = shortUrl;
                notificationTitle = '已複製 PChome Pancake 網址！';
            }
        } else if (window.location.hostname === 'tw.news.yahoo.com') {
            const shortUrl = convertToYahooShare(url);
            if (shortUrl !== url) {
                url = shortUrl;
                notificationTitle = '已複製 Yahoo 新聞分享網址！';
            }
        }

        GM_setClipboard(url, 'text');
        showNotification(url, notificationTitle);
    }

    // ========== 初始化 ==========

    // 監聽鍵盤事件（所有網站）；只接受瀏覽器產生的可信使用者操作。
    document.addEventListener('keydown', function (e) {
        if (!e.isTrusted) return;

        // Ctrl+Shift+C
        if (e.code === 'KeyC' && e.ctrlKey && e.shiftKey &&
            !e.altKey && !e.metaKey && !e.repeat) {
            e.preventDefault();
            e.stopPropagation();
            copyCurrentUrl();
        }
    }, true);

})();
