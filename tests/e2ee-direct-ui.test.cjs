const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const ts = require("typescript")
const React = require("react")
const { renderToStaticMarkup } = require("react-dom/server")

// Render the actual component without running browser effects or touching storage.
function render(props, expectReview = false) {
  let reviewMounted = false
  const source = fs.readFileSync("src/components/Chat/ExperimentalConversation.tsx", "utf8")
  const { outputText } = ts.transpileModule(source, {
    fileName: "ExperimentalConversation.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  })
  const mod = { exports: {} }
  function load(name) {
    if (name === "react/jsx-runtime") {
      const runtime = require(name)
      return { ...runtime, jsx(type, props, key) {
        if (type?.name === "PilotHistoryReview") reviewMounted = true
        return runtime.jsx(type, props, key)
      } }
    }
    if (name === "next-auth/react") return { useSession: () => ({ status: "authenticated", data: { user: { id: "alice" } } }) }
    if (name === "@/lib/e2ee/sas-contract") return { sasSessionIdentity: () => "session" }
    if (name === "./ReservedDraftNotice") {
      const component = { exports: {} }
      const { outputText } = ts.transpileModule(fs.readFileSync("src/components/Chat/ReservedDraftNotice.tsx","utf8"), {
        fileName: "ReservedDraftNotice.tsx",
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      })
      new Function("require","module","exports",outputText)(load,component,component.exports)
      return component.exports
    }
    if (name === "next/link") return { default: "a" }
    if (name.startsWith("@/")) return {}
    return require(name)
  }
  new Function("require", "module", "exports", outputText)(load, mod, mod.exports)
  const html = renderToStaticMarkup(React.createElement(mod.exports.default, {
    accountId: "alice", peerId: "bob", peerName: "Bob", ...props,
  }))
  assert.equal(reviewMounted, expectReview)
  return html
}

test("production direct chat excludes staging migration and test prompts", () => {
  const directActivationId = "a".repeat(32)
  const production = render({ productionDirect: true, directActivationId })
  assert.match(production, /End-to-end encrypted text/)
  assert.match(production, /Plaintext remains blocked/)
  assert.match(production, /Encrypted message/)
  assert.doesNotMatch(production, /Experimental encrypted conversation|staging|pilot|synthetic|test room key|Encrypted test history/i)
  assert.match(render({ directActivationId }, true), /Reserved direct ciphertext pilot/)
  assert.match(render({}), /Real chat encryption is inactive/)
})
