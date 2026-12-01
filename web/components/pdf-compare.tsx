import { Dialog } from '@base-ui/react/dialog'
import CloseRegular from '@mingcute/react/core-regular/close'
import ExternalLinkRegular from '@mingcute/react/core-regular/external-link'
import LeftRegular from '@mingcute/react/core-regular/left'
import RightRegular from '@mingcute/react/core-regular/right'
import { useEffect, useRef, useState } from 'react'
import { Document, Page, pdfjs } from 'react-pdf'
import 'react-pdf/dist/Page/TextLayer.css'
import { Button } from './ui/button.tsx'

const pdfjsAssets = `/assets/pdfjs-${pdfjs.version}`
pdfjs.GlobalWorkerOptions.workerSrc = `${pdfjsAssets}/pdf.worker.min.mjs`

const documentOptions = {
  cMapUrl: `${pdfjsAssets}/cmaps/`,
  cMapPacked: true,
}

function PdfPane({ label, url }: { label: string; url: string }) {
  const [page, setPage] = useState(1)
  const [pages, setPages] = useState(0)
  const [width, setWidth] = useState(0)
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const element = container.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return <section className="pdf-pane" aria-label={label}>
    <div className="pdf-pane-toolbar">
      <h3>{label}</h3>
      <div className="pdf-navigation">
        <Button type="button" variant="outline" aria-label={label + '上一页'} disabled={page <= 1} onClick={() => setPage(page - 1)}><LeftRegular aria-hidden="true" />上一页</Button>
        <span aria-live="polite">{pages ? `${page} / ${pages}` : '—'}</span>
        <Button type="button" variant="outline" aria-label={label + '下一页'} disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页<RightRegular aria-hidden="true" /></Button>
      </div>
    </div>
    <div className="pdf-paper" ref={container}>
      <Document file={url} options={documentOptions} onLoadSuccess={document => setPages(document.numPages)}
        loading={<p>正在打开 PDF…</p>} error={<p role="alert">无法读取{label} PDF。</p>}>
        {pages > 0 && width > 0 && <Page pageNumber={page} width={width} renderAnnotationLayer={false} />}
      </Document>
    </div>
    <a className="pdf-open" href={url} target="_blank" rel="noreferrer">在新标签页打开{label}<ExternalLinkRegular size={14} aria-hidden="true" /></a>
  </section>
}

export default function PdfCompare({ original, translated, draft }: { original?: string; translated?: string; draft?: string }) {
  return <>
    <div className="pdf-dialog-head">
      <Dialog.Title>论文 PDF</Dialog.Title>
      <Dialog.Close render={<Button variant="outline" />}><CloseRegular aria-hidden="true" />关闭</Dialog.Close>
    </div>
    <div className={'pdf-comparison' + (original && translated ? ' comparing' : '')}>
      {original && <PdfPane label="原文" url={original} />}
      {translated && <PdfPane label="译文" url={translated} />}
      {draft && <PdfPane label="编译稿" url={draft} />}
    </div>
  </>
}
