import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export default function MarkdownSummary({ source }: { source: string }) {
  return <div className="summary-markdown"><Markdown skipHtml remarkPlugins={[remarkGfm]}>{source}</Markdown></div>
}
