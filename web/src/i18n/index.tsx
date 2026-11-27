import { createContext, useContext, useState, type ReactNode } from "react";

export type Locale = "en" | "vi";

const STORAGE_KEY = "edge_router_locale";

const EN = {
  // Brand & Auth
  "app.name": "EdgeRouter",
  "app.subtitle": "Serverless AI Gateway",
  "auth.title": "Unlock EdgeRouter",
  "auth.subtitle": "Enter your master AUTH_TOKEN to manage providers, keys, and routing.",
  "auth.tokenLabel": "Master Bearer Token",
  "auth.tokenPlaceholder": "Enter AUTH_TOKEN...",
  "auth.submit": "Sign In",
  "auth.verifying": "Verifying...",
  "auth.invalid": "Invalid or missing AUTH_TOKEN.",
  "auth.failClosedHint": "Protected routes fail closed until AUTH_TOKEN is configured in Worker secrets or KV.",
  "auth.lock": "Lock Session",

  // Navigation & Headers
  "nav.endpoint": "Endpoint & Keys",
  "nav.providers": "Providers & OAuth",
  "nav.combos": "Combos & Routing",
  "nav.usage": "Usage & Circuits",
  "nav.cliTools": "CLI Tools",
  "nav.settings": "Settings",
  "nav.system": "System",
  "nav.integrations": "Integrations",

  "page.endpoint.title": "Endpoint & Virtual Keys",
  "page.endpoint.desc": "API endpoints and scoped client virtual keys",
  "page.providers.title": "Providers & OAuth",
  "page.providers.desc": "Manage AI provider keys, custom endpoints, and Antigravity OAuth",
  "page.combos.title": "Combos & Routing",
  "page.combos.desc": "Multi-provider fallback pipelines and routing strategies",
  "page.usage.title": "Usage & Circuits",
  "page.usage.desc": "Token consumption, estimated cost, and provider circuit breakers",
  "page.cliTools.title": "CLI Tools",
  "page.cliTools.desc": "Ready-to-use configuration snippets for coding agents and IDEs",
  "page.settings.title": "Settings",
  "page.settings.desc": "Security, routing defaults, web search, and media capabilities",

  // Common
  "common.save": "Save",
  "common.saving": "Saving...",
  "common.cancel": "Cancel",
  "common.close": "Close",
  "common.create": "Create",
  "common.creating": "Creating...",
  "common.delete": "Delete",
  "common.edit": "Edit",
  "common.add": "Add",
  "common.remove": "Remove",
  "common.refresh": "Refresh",
  "common.test": "Test",
  "common.testing": "Testing...",
  "common.copy": "Copy",
  "common.copied": "Copied",
  "common.search": "Search...",
  "common.enabled": "Enabled",
  "common.disabled": "Disabled",
  "common.active": "Active",
  "common.inactive": "Inactive",
  "common.loading": "Loading...",
  "common.confirm": "Confirm",
  "common.all": "All",
  "common.freeTier": "Free Tier",
  "common.paid": "Paid",
  "common.kvConnected": "KV Connected",
  "common.kvMemory": "In-Memory Mode",
  "common.workersAiReady": "Workers AI Ready",
  "common.language": "Language",
  "common.switchTheme": "Switch theme",

  // Endpoint & Virtual Keys
  "endpoint.apiEndpoints": "Gateway Endpoints",
  "endpoint.apiEndpointsDesc": "Use any OpenAI, Anthropic, or Responses compatible client with your master token or a virtual key.",
  "endpoint.virtualKeys": "Virtual API Keys",
  "endpoint.virtualKeysDesc": "Issue scoped sk-vr-* keys with model allowlists, RPM limits, and USD budgets.",
  "endpoint.createKey": "Create Virtual Key",
  "endpoint.noKeys": "No virtual keys created yet.",
  "endpoint.keyCreatedTitle": "Virtual Key Created — Copy Now",
  "endpoint.keyCreatedDesc": "This full token is shown only once. Store it securely before closing.",
  "endpoint.keyName": "Key Name",
  "endpoint.allowedModels": "Allowed Models (comma-separated)",
  "endpoint.allowedModelsHint": "Use * for all models, or patterns like groq/*, gemini-3.8-flash",
  "endpoint.rpmLimit": "RPM Limit (optional)",
  "endpoint.dailyBudget": "Daily Budget USD (optional)",
  "endpoint.monthlyBudget": "Monthly Budget USD (optional)",
  "endpoint.deleteKeyTitle": "Delete Virtual Key",
  "endpoint.deleteKeyMsg": "Are you sure you want to revoke this virtual key? Clients using it will immediately receive 401.",

  // Providers & OAuth
  "providers.addOpenAI": "Add OpenAI Compatible",
  "providers.addAnthropic": "Add Anthropic Compatible",
  "providers.filterAll": "All",
  "providers.filterConfigured": "Configured",
  "providers.filterFree": "Free Tier",
  "providers.filterDisabled": "Disabled",
  "providers.antigravityTitle": "Antigravity OAuth Pool (Google Cloud Code Assist)",
  "providers.antigravityDesc": "Connect one or more Google accounts for zero-cost Gemini & Claude Code Assist routing.",
  "providers.connectGoogle": "Connect Google OAuth",
  "providers.importToken": "Import Token / URL",
  "providers.oauthConfig": "OAuth Client Config",
  "providers.noAccounts": "No Google accounts connected yet.",
  "providers.removeAllAccounts": "Remove All",
  "providers.keysCount": "{count} key(s)",
  "providers.modelsCount": "{count} model(s)",
  "providers.manage": "Manage",
  "providers.tabKeys": "API Keys",
  "providers.tabModels": "Models",
  "providers.tabEndpoint": "Endpoint",
  "providers.addKeysLabel": "Add API Keys (one per line or comma-separated)",
  "providers.addKeysBtn": "Add Keys",
  "providers.clearAllKeys": "Clear All Keys",
  "providers.noKeysStored": "No KV keys stored (environment variables may still apply).",
  "providers.syncModels": "Sync Upstream Models",
  "providers.testModels": "Test Models",
  "providers.addModelPlaceholder": "Add custom model ID...",
  "providers.customEndpointLabel": "Custom Base URL Override",
  "providers.resetEndpoint": "Reset to Default",
  "providers.deleteProvider": "Delete Custom Provider",

  // Combos
  "combos.create": "Create Combo",
  "combos.edit": "Edit Combo",
  "combos.empty": "No combos configured yet.",
  "combos.name": "Combo ID / Name",
  "combos.description": "Description",
  "combos.strategy": "Routing Strategy",
  "combos.targets": "Target Pipeline",
  "combos.addTarget": "Add Target",
  "combos.testCombo": "Test Combo",
  "combos.deleteTitle": "Delete Combo",
  "combos.deleteMsg": "Delete combo \"{name}\"? Built-in defaults stay deleted unless recreated.",

  // Usage & Circuits
  "usage.totalRequests": "Total Requests (Monthly)",
  "usage.inputTokens": "Input Tokens",
  "usage.outputTokens": "Output Tokens",
  "usage.estCost": "Est. Cost (Monthly)",
  "usage.healthyCircuits": "Healthy Circuits",
  "usage.principalBreakdown": "Usage by Key",
  "usage.circuitsTitle": "Provider Circuit Breakers",
  "usage.circuitsDesc": "Providers trip automatically after 5 consecutive transient failures and recover after cooldown.",
  "usage.resetCircuit": "Reset",
  "usage.daily": "Daily",
  "usage.monthly": "Monthly",

  // CLI Tools
  "cli.selectEndpoint": "Gateway Endpoint",
  "cli.selectKey": "API Key / Token",
  "cli.selectModel": "Model or Combo",
  "cli.configure": "Configure",
  "cli.snippet": "Configuration Snippet",

  // Settings
  "settings.securityTitle": "Gateway Authentication (AUTH_TOKEN)",
  "settings.securityDesc": "Store a custom master token in KV OMNI_KEYS so it persists across Worker redeploys.",
  "settings.kvTokenActive": "Custom KV token active",
  "settings.envTokenActive": "Using Worker env AUTH_TOKEN",
  "settings.newToken": "New Master Token",
  "settings.updateToken": "Save KV Token",
  "settings.revertToken": "Revert to Env Token",
  "settings.routingTitle": "Routing & Optimization Pipeline",
  "settings.routingDesc": "Configure default routing strategy, output style, and request middleware.",
  "settings.defaultStrategy": "Default Routing Strategy",
  "settings.defaultStyle": "Default Output Style",
  "settings.modalityBridge": "Modality Bridge (Vision-to-Text fallback)",
  "settings.contextCompression": "Context Compression & Deduplication",
  "settings.jinaReader": "Jina Reader (/v1/web/fetch)",
  "settings.mcpServer": "MCP Server (/api/mcp/*)",
  "settings.quotaSharing": "Global Quota Sharing",
  "settings.searchTitle": "Web Search & RAG (/v1/search)",
  "settings.searchDesc": "Configure search engine priority and API keys. DuckDuckGo works keyless as fallback.",
  "settings.activeEngine": "Active Search Engine",
  "settings.testSearch": "Test Search",
  "settings.testQueryPlaceholder": "Enter a test search query...",
  "settings.mediaTitle": "Media & Workers AI Endpoints",
  "settings.mediaDesc": "Built-in OpenAI-compatible image and audio endpoints powered by Cloudflare Workers AI.",
} as const;

export type TranslationKey = keyof typeof EN;

const VI: Record<TranslationKey, string> = {
  "app.name": "EdgeRouter",
  "app.subtitle": "Cổng AI Serverless",
  "auth.title": "Mở khóa EdgeRouter",
  "auth.subtitle": "Nhập AUTH_TOKEN quản trị để quản lý nhà cung cấp, khóa API và định tuyến.",
  "auth.tokenLabel": "Master Bearer Token",
  "auth.tokenPlaceholder": "Nhập AUTH_TOKEN...",
  "auth.submit": "Đăng nhập",
  "auth.verifying": "Đang xác thực...",
  "auth.invalid": "AUTH_TOKEN không hợp lệ hoặc bị thiếu.",
  "auth.failClosedHint": "Các route được bảo vệ sẽ từ chối truy cập cho đến khi cấu hình AUTH_TOKEN trong Worker secrets hoặc KV.",
  "auth.lock": "Khóa phiên",

  "nav.endpoint": "Endpoint & Khóa",
  "nav.providers": "Nhà cung cấp & OAuth",
  "nav.combos": "Combo & Định tuyến",
  "nav.usage": "Thống kê & Mạch ngắt",
  "nav.cliTools": "Công cụ CLI",
  "nav.settings": "Cài đặt",
  "nav.system": "Hệ thống",
  "nav.integrations": "Tích hợp",

  "page.endpoint.title": "Endpoint & Khóa ảo",
  "page.endpoint.desc": "Các endpoint API và khóa ảo phân quyền cho client",
  "page.providers.title": "Nhà cung cấp & OAuth",
  "page.providers.desc": "Quản lý khóa API, endpoint tùy chỉnh và Antigravity OAuth",
  "page.combos.title": "Combo & Định tuyến",
  "page.combos.desc": "Chuỗi dự phòng đa nhà cung cấp và chiến lược định tuyến",
  "page.usage.title": "Thống kê & Mạch ngắt",
  "page.usage.desc": "Lượng token tiêu thụ, chi phí ước tính và trạng thái circuit breaker",
  "page.cliTools.title": "Công cụ CLI",
  "page.cliTools.desc": "Cấu hình mẫu sẵn sàng sao chép cho các công cụ lập trình AI",
  "page.settings.title": "Cài đặt",
  "page.settings.desc": "Bảo mật, mặc định định tuyến, tìm kiếm web và media",

  "common.save": "Lưu",
  "common.saving": "Đang lưu...",
  "common.cancel": "Hủy",
  "common.close": "Đóng",
  "common.create": "Tạo",
  "common.creating": "Đang tạo...",
  "common.delete": "Xóa",
  "common.edit": "Sửa",
  "common.add": "Thêm",
  "common.remove": "Gỡ bỏ",
  "common.refresh": "Làm mới",
  "common.test": "Kiểm tra",
  "common.testing": "Đang kiểm tra...",
  "common.copy": "Sao chép",
  "common.copied": "Đã sao chép",
  "common.search": "Tìm kiếm...",
  "common.enabled": "Đang bật",
  "common.disabled": "Đã tắt",
  "common.active": "Hoạt động",
  "common.inactive": "Không hoạt động",
  "common.loading": "Đang tải...",
  "common.confirm": "Xác nhận",
  "common.all": "Tất cả",
  "common.freeTier": "Miễn phí",
  "common.paid": "Trả phí",
  "common.kvConnected": "Đã kết nối KV",
  "common.kvMemory": "Chế độ bộ nhớ tạm",
  "common.workersAiReady": "Workers AI sẵn sàng",
  "common.language": "Ngôn ngữ",
  "common.switchTheme": "Đổi giao diện",

  "endpoint.apiEndpoints": "Endpoint Cổng API",
  "endpoint.apiEndpointsDesc": "Dùng với mọi client tương thích OpenAI, Anthropic hoặc Responses bằng master token hoặc khóa ảo.",
  "endpoint.virtualKeys": "Khóa API Ảo",
  "endpoint.virtualKeysDesc": "Cấp khóa sk-vr-* giới hạn theo model, RPM và ngân sách USD.",
  "endpoint.createKey": "Tạo khóa ảo",
  "endpoint.noKeys": "Chưa có khóa ảo nào.",
  "endpoint.keyCreatedTitle": "Đã tạo khóa ảo — Sao chép ngay",
  "endpoint.keyCreatedDesc": "Khóa đầy đủ chỉ hiển thị một lần duy nhất. Hãy lưu lại trước khi đóng.",
  "endpoint.keyName": "Tên khóa",
  "endpoint.allowedModels": "Model được phép (cách nhau bởi dấu phẩy)",
  "endpoint.allowedModelsHint": "Dùng * cho tất cả model, hoặc mẫu như groq/*, gemini-3.8-flash",
  "endpoint.rpmLimit": "Giới hạn RPM (tùy chọn)",
  "endpoint.dailyBudget": "Ngân sách ngày USD (tùy chọn)",
  "endpoint.monthlyBudget": "Ngân sách tháng USD (tùy chọn)",
  "endpoint.deleteKeyTitle": "Xóa khóa ảo",
  "endpoint.deleteKeyMsg": "Bạn có chắc muốn thu hồi khóa ảo này? Client đang dùng sẽ nhận lỗi 401 ngay lập tức.",

  "providers.addOpenAI": "Thêm OpenAI Compatible",
  "providers.addAnthropic": "Thêm Anthropic Compatible",
  "providers.filterAll": "Tất cả",
  "providers.filterConfigured": "Đã cấu hình",
  "providers.filterFree": "Miễn phí",
  "providers.filterDisabled": "Đã tắt",
  "providers.antigravityTitle": "Nhóm tài khoản Antigravity OAuth (Google Cloud Code Assist)",
  "providers.antigravityDesc": "Kết nối một hoặc nhiều tài khoản Google để định tuyến Gemini & Claude Code Assist miễn phí.",
  "providers.connectGoogle": "Kết nối Google OAuth",
  "providers.importToken": "Nhập Token / URL",
  "providers.oauthConfig": "Cấu hình OAuth Client",
  "providers.noAccounts": "Chưa có tài khoản Google nào được kết nối.",
  "providers.removeAllAccounts": "Xóa tất cả",
  "providers.keysCount": "{count} khóa",
  "providers.modelsCount": "{count} model",
  "providers.manage": "Quản lý",
  "providers.tabKeys": "Khóa API",
  "providers.tabModels": "Model",
  "providers.tabEndpoint": "Endpoint",
  "providers.addKeysLabel": "Thêm khóa API (mỗi dòng một khóa hoặc cách nhau bởi dấu phẩy)",
  "providers.addKeysBtn": "Thêm khóa",
  "providers.clearAllKeys": "Xóa toàn bộ khóa",
  "providers.noKeysStored": "Chưa lưu khóa nào trong KV (biến môi trường vẫn có thể đang hoạt động).",
  "providers.syncModels": "Đồng bộ model từ Upstream",
  "providers.testModels": "Kiểm tra model",
  "providers.addModelPlaceholder": "Thêm ID model tùy chỉnh...",
  "providers.customEndpointLabel": "Ghi đè Base URL tùy chỉnh",
  "providers.resetEndpoint": "Khôi phục mặc định",
  "providers.deleteProvider": "Xóa nhà cung cấp tùy chỉnh",

  "combos.create": "Tạo Combo",
  "combos.edit": "Sửa Combo",
  "combos.empty": "Chưa có combo nào.",
  "combos.name": "ID / Tên Combo",
  "combos.description": "Mô tả",
  "combos.strategy": "Chiến lược định tuyến",
  "combos.targets": "Danh sách đích",
  "combos.addTarget": "Thêm đích",
  "combos.testCombo": "Kiểm tra Combo",
  "combos.deleteTitle": "Xóa Combo",
  "combos.deleteMsg": "Xóa combo \"{name}\"? Combo mặc định đã xóa sẽ không tự khôi phục trừ khi tạo lại.",

  "usage.totalRequests": "Tổng yêu cầu (Tháng)",
  "usage.inputTokens": "Token đầu vào",
  "usage.outputTokens": "Token đầu ra",
  "usage.estCost": "Chi phí ước tính (Tháng)",
  "usage.healthyCircuits": "Mạch khỏe mạnh",
  "usage.principalBreakdown": "Thống kê theo khóa",
  "usage.circuitsTitle": "Circuit Breaker nhà cung cấp",
  "usage.circuitsDesc": "Nhà cung cấp tự động ngắt sau 5 lỗi liên tiếp và phục hồi sau thời gian chờ.",
  "usage.resetCircuit": "Đặt lại",
  "usage.daily": "Hôm nay",
  "usage.monthly": "Tháng này",

  "cli.selectEndpoint": "Endpoint cổng",
  "cli.selectKey": "Khóa API / Token",
  "cli.selectModel": "Model hoặc Combo",
  "cli.configure": "Cấu hình",
  "cli.snippet": "Đoạn cấu hình",

  "settings.securityTitle": "Xác thực cổng (AUTH_TOKEN)",
  "settings.securityDesc": "Lưu master token tùy chỉnh vào KV OMNI_KEYS để giữ nguyên qua các lần deploy lại.",
  "settings.kvTokenActive": "Đang dùng token tùy chỉnh trong KV",
  "settings.envTokenActive": "Đang dùng AUTH_TOKEN từ biến môi trường Worker",
  "settings.newToken": "Master Token mới",
  "settings.updateToken": "Lưu token vào KV",
  "settings.revertToken": "Quay về token môi trường",
  "settings.routingTitle": "Định tuyến & Tối ưu hóa",
  "settings.routingDesc": "Cấu hình chiến lược định tuyến mặc định, phong cách trả lời và middleware.",
  "settings.defaultStrategy": "Chiến lược định tuyến mặc định",
  "settings.defaultStyle": "Phong cách đầu ra mặc định",
  "settings.modalityBridge": "Modality Bridge (Chuyển ảnh thành mô tả cho model text)",
  "settings.contextCompression": "Nén ngữ cảnh & Khử trùng lặp",
  "settings.jinaReader": "Jina Reader (/v1/web/fetch)",
  "settings.mcpServer": "Máy chủ MCP (/api/mcp/*)",
  "settings.quotaSharing": "Chia sẻ hạn mức toàn cục",
  "settings.searchTitle": "Tìm kiếm Web & RAG (/v1/search)",
  "settings.searchDesc": "Cấu hình thứ tự công cụ tìm kiếm và khóa API. DuckDuckGo hoạt động miễn phí không cần khóa.",
  "settings.activeEngine": "Công cụ tìm kiếm chính",
  "settings.testSearch": "Thử tìm kiếm",
  "settings.testQueryPlaceholder": "Nhập từ khóa tìm kiếm thử...",
  "settings.mediaTitle": "Endpoint Media & Workers AI",
  "settings.mediaDesc": "Các endpoint tạo ảnh và xử lý âm thanh tương thích OpenAI chạy trên Cloudflare Workers AI.",
};

const DICTS: Record<Locale, Record<TranslationKey, string>> = { en: EN, vi: VI };

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "vi" || saved === "en") return saved;
    } catch {}
    return "en";
  });

  const setLocale = (next: Locale) => {
    setLocaleState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {}
  };

  const t = (key: TranslationKey, vars?: Record<string, string | number>): string => {
    let text = DICTS[locale][key] ?? EN[key] ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };

  return (
    <I18nContext.Provider value={{ locale, setLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used inside I18nProvider");
  return ctx;
}
