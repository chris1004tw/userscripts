# Chris's Userscripts

## 安裝方式

1. 安裝 [Tampermonkey](https://www.tampermonkey.net/) 瀏覽器擴充套件（[Chrome](https://chromewebstore.google.com/detail/dhdgffkkebhmkfjojejmpbldmpobfkfo)、[Edge](https://microsoftedge.microsoft.com/addons/detail/iikmkjmpaadaobahmlepeloendndfphd)、[Firefox](https://addons.mozilla.org/en-US/firefox/addon/tampermonkey/)、[Safari](https://apps.apple.com/app/tampermonkey/id6738342400)、[Opera](https://addons.opera.com/en/extensions/details/tampermonkey-beta/)）
2. **Chrome 用戶**：前往 `chrome://extensions/` 並開啟右上角的 **Developer mode**
3. **Tampermonkey 設定**：進入 Tampermonkey Settings → 將 **Config mode** 改為 **Advanced**
4. 將 **Content Script API** 改為 **UserScripts API Dynamic**

> 若未更改步驟 4 的設定，首次開啟 Chrome 的分頁將不會套用腳本，需手動重新整理頁面才會生效。

5. 點擊下方的「安裝」連結即可安裝對應腳本

## 通用

> 以下腳本皆為**獨立運作**，可依需求個別安裝。

| 名稱 | 說明 | 版本 | 連&#8288;結 |
| :--- | :--- | :---: | :--- |
| 移除 URL 追蹤 | 自動移除網址中的追蹤參數與商品連結末端的追蹤標記，讓分享連結更乾淨。會保留商品選項、搜尋條件等網站正常運作需要的參數，並清除 Instagram `igsi`／`psln` 與 Bilibili `trackid` 追蹤標記；其他清理規則也會定期更新。 | 0.4.16 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/remove-url-tracker.user.js) |
| 複製當前網址 | 按下 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> 複製目前網址。X/Twitter 會轉成 fxTwitter 連結，Amazon.co.jp、PChome 24h 與蝦皮商品頁則會轉成較短、方便分享的網址；台灣 Yahoo 新聞可取得文章識別碼時使用官方分享短網址，否則保留原網址；Threads 保留原始網址。 | 0.4.7 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/copy-current-url.user.js) |
| 社群媒體影片音量鎖定 | 自動平衡 Facebook、Instagram、Threads、X 影片的響度，減少切換影片時的音量落差。音訊只在本機分析，不放大超過原聲。 | 0.1.6 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/social-media-volume-fix.user.js) |
| Facebook&nbsp;自動最高畫質 | 播放影片時在背景選擇最高解析度，不顯示自動操作的選單，手動設定照常使用；支援中英文選單。不提供畫質選單的播放器維持原設定，最高畫質可能增加流量與緩衝時間。 | 0.1 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/facebook-highest-quality.user.js) |
| Medium&nbsp;付費牆繞過 | 開啟 Medium 文章時，自動跳轉至第三方閱讀服務。可從 Tampermonkey 選單選擇 Freedium、Archive.today 或 ReadMedium，也能關閉自動跳轉。 | 0.1.1 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/bypass-medium-paywall.user.js) |
| Threads&nbsp;自動點擊&nbsp;Spoiler | 自動展開 Threads 中被 Spoiler 隱藏的文字、圖片與影片。支援「Spoiler」、「劇透」、「剧透」、「爆雷」、「스포일러」與「ネタバレ」標籤。 | 0.1.2 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/threads-auto-reveal-spoiler.user.js) |
| PVE&nbsp;自動關閉訂閱提示 | 自動涵蓋任意主機的 HTTP／HTTPS `:8006`，確認英文「No valid subscription」提示，保留其他警告與操作確認，不修改訂閱狀態。反向代理使用其他連接埠時，需自行新增該網址的 `@match`。 | 0.1 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/pve-hide-subscription.user.js) |

> **社群媒體影片音量鎖定：使用方式**
>
> 安裝後會自動調整響度，預設不靜音。將滑鼠移到影片上，按住以下按鍵滾動滾輪，向上調高、向下調低：
>
> - <kbd>Shift</kbd> + 滾輪：調整目標響度，每格 1 LU。
> - <kbd>Shift</kbd>+<kbd>Alt</kbd> + 滾輪：調整備用音量，每格 5 個百分點。
>
> 按 <kbd>Shift</kbd>+<kbd>M</kbd> 切換預設靜音，畫面上方會短暫顯示目前狀態。若上次開啟了靜音，新頁面第一次播放影片時會提醒一次。再按一次即可解除靜音。
>
> 設定會自動儲存。也可以從 Tampermonkey 選單直接輸入數值或切換靜音。若只想調整目前這支影片，請使用網站內建的音量滑桿。
>
> **目標響度（預設 −18 LUFS）**
>
> LUFS 是衡量聲音聽起來有多大聲的單位。在可調範圍內，數值越接近 0 越大聲。
>
> - **−14 LUFS**：接近 [YouTube 常見的響度參考值](https://www.meterplugs.com/blog/2019/09/18/youtube-changes-loudness-reference-to-14-lufs.html)。
> - **−18 LUFS**：建議日常觀看時先從這個值開始。
> - **−22 LUFS**：適合夜間觀看或偏好較小音量時使用。
>
> **備用音量（預設 30%）**
>
> 影片剛開始播放、還沒測出響度，或網站不允許讀取音訊時，才會使用備用音量。畫面顯示「自動調整中」時，調整備用音量不會改變目前的播放音量，也不會限制它的上限。

## NCC

| 名稱 | 說明 | 版本 | 連&#8288;結 |
| :--- | :--- | :---: | :--- |
| NCC&nbsp;驗證碼自動辨識 | 在 NCC 型式認證資料查詢頁面，以 Tesseract.js 7.0.0 在瀏覽器本機辨識五位數字驗證碼；首次使用需下載辨識資源。提供「重新辨識驗證碼」按鈕，可重試同一張圖片；保護手動輸入、不上傳圖片或自動送出查詢。結果不確定時留白，仍需人工核對或輸入。 | 0.1 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/ncc-captcha-solver.user.js) |

## Gemini

| 名稱 | 說明 | 版本 | 連&#8288;結 |
| :--- | :--- | :---: | :--- |
| Gemini 固定使用模型 | 每次開啟 Gemini 時，自動切換到指定的 Flash-Lite、Flash 或 Pro 模型。模型與「延伸思考」可分別從 Tampermonkey 選單設定。 | 0.4.5 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/gemini-fixed-mode.user.js) |

## 替換字體

| 名稱 | 說明 | 版本 | 連&#8288;結 |
| :--- | :--- | :---: | :--- |
| 替換字體為 AppleGothic | 將網頁的一般文字改為 AppleGothic，同時保留圖示、程式碼、終端機及特殊用途字型。若特定網站顯示異常，可從 Tampermonkey 選單將該網站加入黑名單。 | 0.4.18 | [安&#8288;裝](https://github.com/chris1004tw/userscripts/raw/main/force-fonts-applegothic.user.js) |

<!--
## 維護索引

| 腳本／文件 | 主要入口與職責 | 行為測試 |
| :--- | :--- | :--- |
| `remove-url-tracker.user.js` | `compileClearUrlsRules()`／`compileBraveRules()`／`compileFirefoxRules()` 將三個官方 JSON 來源統一成 provider 規則；`migrateLegacyRemoteCacheOnce()` 以版本標記一次清除八個舊快取鍵；`SITE_RULES`／`createLocalCleaningContext()`／`isLocalRemoval()` 執行站點限定規則；`initializeRemoteRuleSourcesOnce()`／`loadRemoteRuleSource()` 延後讀取來源並拒絕空規則或截短更新；`cleanQuery()`／`cleanURL()`／`cleanCurrentURL()` 清理查詢參數與商品連結末端追蹤標記並處理 SPA | `tests/remove-url-tracker.test.js` |
| `copy-current-url.user.js` | metadata 以 `@noframes` 限制頂層執行；`copyCurrentUrl()` 複製與派送，快捷鍵排除 Alt／Meta 與重複事件，Threads 保留原網址；`convertToFxTwitter()` 透過 URL API 正規化 X/Twitter 網址；`convertToAmazonShort()` 簡化 Amazon 商品網址；`convertToShopeeShort()` 僅接受數字 ID 並統一兩種商品路徑；`convertToPancake()` 轉換 PChome 商品網址；`convertToYahooShare()` 取得 Yahoo 官方分享網址；不向 X 介面注入 Icon | `tests/copy-current-url.test.js` |
| `social-media-volume-fix.user.js` | `registerMenu()`／`promptLevel()`／`handleVolumeWheel()` 調整目標響度與備用音量；`handleMuteShortcut()`／`toggleMute()` 切換預設靜音；`showVolumeOsd()`／`showMuteOsd()` 顯示音量與靜音提示；`flushWheelVolume()`／`syncToPage()`／`syncVideo()` 保存與同步；`prepareThreadsCors()` 準備音訊來源；`startMeter()`／`createPowerMeter()`／`adjustLoudness()`／`stopMeter()` 本機響度量測；`handleMediaStateChange()` 處理播放與平台回寫；`processVideoScanQueue()` 逐幀掃描影片 | `tests/social-media-volume-fix.test.js` |
| `bypass-medium-paywall.user.js` | `isServiceUrl()` 服務站辨識；`redirect()` 跳轉 | `tests/bypass-medium-paywall.test.js` |
| `threads-auto-reveal-spoiler.user.js` | metadata `@noframes` 與 runtime 防線限制頂層執行；`queueScan()` 以同一套分幀 traversal 掃描初始與動態內容；`queueScanContinuation()` 僅續接目前 active root；`isSpoilerLabel()` 以短標籤快速路徑支援六種文案；`clickIfNeeded()` 隔離單一按鈕點擊失敗 | `tests/threads-auto-reveal-spoiler.test.js` |
| `gemini-fixed-mode.user.js` | metadata `@noframes` 與 runtime 防線排除 `/_/bscframe` 重複實例；`findModeOption()`／`switchToMode()` 固定三模型；`waitForThinkingOption()`／`syncExtendedThinking()` 獨立同步延伸思考且缺少選項即失敗；`attemptAutoSwitch()` 維持同輪單次同步與三次重試；`updateMainMenuLabel()`／`updateThinkingMenuLabel()` 沿用首次回傳 ID 原地更新兩列 | `tests/gemini-fixed-mode.test.js` |
| `force-fonts-applegothic.user.js` | `buildStyles()` 建立一般字體、以 `<i>` 高召回率保留圖示元素、天貓 `.c-price` 自訂價格字型及其子元素排除、Agoda `ficon`、Trip.com `smarticon`／`ic`／`hotel_desktop_trip-` 與常見 Icon 排除、GitHub 程式碼語意 selector、首頁 utility 邊界與 exact textarea 特異性；`ICON_SELECTORS` 精確保留 inline `Anthropicons-Variable`；`createClassTokenSelector()`／`createClassPrefixSelectors()` 搭配完整 `ficon`、`google-symbols`、PVE Ext JS `x-tool` 結構 token 與 `-icon` 邊界，保留 Agoda、Trip.com、天貓價格、Google Maps 與 PVE 標題列偽元素等頁面原始字型；`registerMenuCommands()` 管理網站黑名單；`init()` 只注入 CSS，不掃描 DOM 或攔截 Canvas | `tests/force-fonts-applegothic.test.js` |
| `ncc-captcha-solver.user.js` | `solveCaptcha()`／`prepareCaptchaCanvas()` 以 Tesseract.js 7.0.0 在本機 OCR，`queueCaptchaRecognition()`／`processCaptcha()` 串行處理圖片更新、丟棄過期結果並保留辨識期間的手動輸入；`cleanup()` 管理 worker、逾時與頁面生命週期 | `tests/ncc-captcha-solver.test.js` |
| `pve-hide-subscription.user.js` | `dismissSubscriptionNotice()` 精確確認訂閱提示；`queueDialog()` 處理動態與重用視窗 | `tests/pve-hide-subscription.test.js` |
| `facebook-highest-quality.user.js` | `handlePlaying()` 處理新影片；`selectHighestQuality()` 選擇最高解析度；`hideAutomaticMenus()`／`restoreMenus()` 管理背景選單 | `tests/facebook-highest-quality.test.js` |
| `README.md`／metadata | 版本、反向連結與 JSDoc 一致性 | `tests/documentation-consistency.test.js` |
-->

---

## 參考來源

- 移除 URL 追蹤的遠端 JSON 規則由 [ClearURLs Rules](https://github.com/ClearURLs/Rules)、[Brave Clean URLs](https://github.com/brave/adblock-lists/blob/master/brave-lists/clean-urls.json) 與 [Firefox Query Stripping](https://firefox-source-docs.mozilla.org/toolkit/components/antitracking/anti-tracking/query-stripping/index.html) 提供
- PChome 短網址服務由 [p.pancake.tw](https://p.pancake.tw/) 提供
- 蝦皮轉換短網址參考自 [gnehs/userscripts](https://github.com/gnehs/userscripts)
- 社群媒體影片音量鎖定原始版本由 [ttoan12](https://github.com/ttoan12/social-network-video-volume-fix) 開發
- NCC 驗證碼辨識使用 [Tesseract.js](https://github.com/naptha/tesseract.js) 7.0.0，在瀏覽器本機執行 OCR

程式碼主要由 Claude Opus 4.6 Thinking、GPT-5.6 Sol 協助完成。
