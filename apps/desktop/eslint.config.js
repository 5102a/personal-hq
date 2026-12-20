import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";

export default tseslint.config(
  { ignores: ["dist", "node_modules", "src-tauri/target", "src-tauri/gen"] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message:
            "dangerouslySetInnerHTML is forbidden in the renderer. Render untrusted text as plain text.",
        },
        {
          selector:
            "CallExpression[callee.name='fetch'] > Literal[value=/^https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])/i]",
          message:
            "Direct loopback fetch from the renderer is forbidden. Route all loopback requests through Tauri Rust IPC.",
        },
        {
          selector:
            "CallExpression[callee.name='fetch'] > TemplateLiteral[expressions.length>=0] TemplateElement[value.raw=/^https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])/i]",
          message:
            "Direct loopback fetch from the renderer is forbidden. Route all loopback requests through Tauri Rust IPC.",
        },
        {
          // Catches `const url = ...; fetch(url)`, `const f = fetch; f(url)` and
          // member accesses such as `window.fetch(url)`, which the literal
          // selectors above cannot see.
          selector: "Identifier[name='fetch']",
          message:
            "Direct fetch from the renderer is forbidden, including via variables or aliases. Route loopback requests through Tauri Rust IPC.",
        },
        {
          selector: "MemberExpression[computed=true][property.value='fetch']",
          message:
            "Direct fetch from the renderer is forbidden, including computed property access. Route loopback requests through Tauri Rust IPC.",
        },
        {
          selector: "Identifier[name='XMLHttpRequest']",
          message:
            "XMLHttpRequest is forbidden in the renderer, including via variables or aliases. Route requests through Tauri Rust IPC.",
        },
        {
          selector: "MemberExpression[computed=true][property.value='XMLHttpRequest']",
          message:
            "XMLHttpRequest is forbidden in the renderer, including computed property access. Route requests through Tauri Rust IPC.",
        },
        {
          selector: "NewExpression[callee.name='WebSocket']",
          message:
            "Direct WebSocket connections from the renderer are forbidden. Subscribe via Tauri Rust IPC.",
        },
        {
          selector: "NewExpression[callee.name='EventSource']",
          message:
            "Direct EventSource (SSE) connections from the renderer are forbidden. Subscribe via Tauri Rust IPC.",
        },
      ],
    },
  },
);
