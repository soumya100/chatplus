"use client"

import { Fragment } from "react"
import { Listbox, Transition } from "@headlessui/react"
import { Check, ChevronDown, FileText, Sparkles, Code2 } from "lucide-react"
import { artifactFormats, type ArtifactFormat } from "@/lib/ai/artifacts"

export const documentFormatDetails = {
  "": { label: "Auto detect", short: "Documents", description: "Choose from your request", extension: "", tone: "bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" },
  pdf: { label: "PDF document", short: "PDF", description: "Reports and print-ready files", extension: ".pdf", tone: "bg-rose-500/10 text-rose-600 dark:text-rose-300" },
  docx: { label: "Word document", short: "Word", description: "Editable documents", extension: ".docx", tone: "bg-blue-500/10 text-blue-600 dark:text-blue-300" },
  xlsx: { label: "Excel workbook", short: "Excel", description: "Tables and multiple sheets", extension: ".xlsx", tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
  csv: { label: "CSV spreadsheet", short: "CSV", description: "Portable tabular data", extension: ".csv", tone: "bg-teal-500/10 text-teal-700 dark:text-teal-300" },
  txt: { label: "Plain text", short: "Text", description: "Simple text files", extension: ".txt", tone: "bg-slate-500/10 text-slate-600 dark:text-slate-300" },
  md: { label: "Markdown", short: "Markdown", description: "Structured text and notes", extension: ".md", tone: "bg-violet-500/10 text-violet-600 dark:text-violet-300" },
} satisfies Record<ArtifactFormat | "", { label: string; short: string; description: string; extension: string; tone: string }>

type Format = ArtifactFormat | ""
type Props = { value: Format; onChange: (value: Format) => void; disabled?: boolean }
const formats: Format[] = ["", ...artifactFormats]

export default function DocumentFormatMenu({ value, onChange, disabled = false }: Props) {
  const selected = documentFormatDetails[value]
  return (
    <Listbox value={value} onChange={onChange} disabled={disabled}>
      {({ open }) => (
        <div className="relative shrink-0">
          <Listbox.Button aria-label="Document output format" className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-2.5 py-2 text-left text-xs font-semibold shadow-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 ${value ? "border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-400/30 dark:bg-indigo-400/10 dark:text-indigo-200" : "border-slate-200 bg-white text-slate-700 hover:border-indigo-300 dark:border-white/10 dark:bg-zinc-800 dark:text-slate-200"}`}>
            <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${selected.tone}`}>{value ? <FileText size={15} aria-hidden="true"/> : <Sparkles size={15} aria-hidden="true"/>}</span>
            <span>{selected.short}</span>
            <ChevronDown size={14} aria-hidden="true" className={`shrink-0 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`}/>
          </Listbox.Button>
          <Transition as={Fragment} enter="transition ease-out duration-150" enterFrom="opacity-0 translate-y-1 scale-95" enterTo="opacity-100 translate-y-0 scale-100" leave="transition ease-in duration-100" leaveFrom="opacity-100 translate-y-0 scale-100" leaveTo="opacity-0 translate-y-1 scale-95">
            <Listbox.Options aria-label="Document formats" className="absolute bottom-full left-0 z-40 mb-2 max-h-[min(25rem,42dvh)] w-[min(18rem,calc(100vw-4rem))] origin-bottom-left overflow-y-auto overscroll-contain rounded-2xl border border-slate-200 bg-white p-1.5 shadow-2xl shadow-slate-900/15 ring-1 ring-black/5 focus:outline-none dark:border-white/10 dark:bg-zinc-900 dark:shadow-black/40 dark:ring-white/5">
              <li aria-hidden="true" role="presentation" className="px-3 pb-2 pt-2">
                <p className="text-xs font-semibold text-slate-900 dark:text-white">Output format</p>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">Choose the type of file to create</p>
              </li>
              {formats.map(format => {
                const detail = documentFormatDetails[format]
                return (
                  <Listbox.Option key={format || "auto"} value={format} className={({ active, selected }) => `relative flex min-h-[52px] cursor-pointer select-none items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors ${selected ? "bg-indigo-50 dark:bg-indigo-400/10" : active ? "bg-slate-100 dark:bg-white/5" : ""} ${active ? "ring-1 ring-inset ring-indigo-300 dark:ring-indigo-400/40" : ""}`}>
                    {({ selected }) => (
                      <>
                        <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${detail.tone}`}>{format === "" ? <Sparkles size={17} aria-hidden="true"/> : format === "md" ? <Code2 size={17} aria-hidden="true"/> : <FileText size={17} aria-hidden="true"/>}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-semibold leading-5 text-slate-800 dark:text-slate-100">{detail.label}</span>
                          <span className="block text-[10px] leading-4 text-slate-500 dark:text-slate-400">{detail.description}</span>
                        </span>
                        {selected ? <Check size={16} aria-hidden="true" className="shrink-0 text-indigo-600 dark:text-indigo-300"/> : <span aria-hidden="true" className="shrink-0 text-[10px] font-medium text-slate-400">{detail.extension}</span>}
                      </>
                    )}
                  </Listbox.Option>
                )
              })}
            </Listbox.Options>
          </Transition>
        </div>
      )}
    </Listbox>
  )
}
