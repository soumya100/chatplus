const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const ts = require("typescript")
const React = require("react")
const { renderToStaticMarkup } = require("react-dom/server")

// Render the actual component without running browser effects or touching storage.
function render(props) {
  const source = fs.readFileSync("src/components/Chat/ExperimentalConversation.tsx", "utf8")
  const { outputText } = ts.transpileModule(source, {
    fileName: "ExperimentalConversation.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  })
  const mod = { exports: {} }
  function load(name) {
    if (name === "next-auth/react") return { useSession: () => ({ status: "authenticated", data: { user: { id: "alice" } } }) }
    if (name === "@/lib/e2ee/sas-contract") return { sasSessionIdentity: () => "session" }
    if (name === "next/link") return { default: "a" }
    if (name.startsWith("@/")) return {}
    return require(name)
  }
  new Function("require", "module", "exports", outputText)(load, mod, mod.exports)
  return renderToStaticMarkup(React.createElement(mod.exports.default, {
    accountId: "alice", peerId: "bob", peerName: "Bob", ...props,
  }))
}

test("production direct chat excludes staging migration and test prompts", () => {
  const directActivationId = "a".repeat(32)
  const production = render({ productionDirect: true, directActivationId })
  assert.match(production, /End-to-end encrypted text/)
  assert.match(production, /Plaintext remains blocked/)
  assert.match(production, /Encrypted message/)
  assert.doesNotMatch(production, /staging|pilot|synthetic|test room key|Encrypted test history/i)
  assert.match(render({ directActivationId }), /Review staging history/)
  assert.match(render({}), /Real chat encryption is inactive/)
})
