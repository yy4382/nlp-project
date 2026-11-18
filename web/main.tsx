import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { App } from './app.tsx'
import './studio.css'

const root = document.getElementById('root')
if (!root) throw new Error('Paper Studio root is missing.')
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

createRoot(root).render(<StrictMode><QueryClientProvider client={client}><App /></QueryClientProvider></StrictMode>)
