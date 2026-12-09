import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { Box, Feather, Flame, Hammer, Package, Plus, Search, Smartphone, Upload, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { api, q, type Server } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { useLive } from '@/lib/live'
import { useServers } from '@/lib/servers'
import { bytes, cn } from '@/lib/format'
import { Button, Callout, Checkbox, Dialog, Field, Input, Progress, Segmented, Select, Skeleton, errorToast, type ButtonProps } from './ui'

const TYPES = [
  { id: 'vanilla', name: 'Vanilla', desc: 'The official Mojang server', icon: <Box /> },
  { id: 'paper', name: 'Paper', desc: 'Fast, supports plugins', icon: <Zap /> },
  { id: 'bedrock', name: 'Bedrock', desc: 'Phones & consoles too, via Geyser', icon: <Smartphone /> },
  { id: 'fabric', name: 'Fabric', desc: 'Lightweight mods', icon: <Feather />, modded: true },
  { id: 'forge', name: 'Forge', desc: 'Classic modpacks', icon: <Hammer />, modded: true },
  { id: 'neoforge', name: 'NeoForge', desc: 'Modern Forge modpacks', icon: <Flame />, modded: true },
  { id: 'modpack', name: 'Modpack', desc: 'One-click Modrinth packs', icon: <Package />, modded: true },
]

function CreateDialog({ onClose }: { onClose: () => void }) {
  const { host } = useLive()
  const { reload } = useServers()
  const navigate = useNavigate()
  const [type, setType] = useState('paper')
  const [pack, setPack] = useState<{ id: string; title: string } | null>(null)
  const [packSource, setPackSource] = useState<'modrinth' | 'upload'>('modrinth')
  const [mrpack, setMrpack] = useState<File | null>(null)
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  useEffect(() => { const t = setTimeout(() => setDebounced(query), 350); return () => clearTimeout(t) }, [query])
  const packs = useApi<{ hits: { id: string; title: string; description: string; icon: string | null; downloads: number }[] }>(type === 'modpack' ? `/servers/create/modpacks${q({ q: debounced })}` : null)
  const { data, loading, error } = useApi<{ versions: { id: string; label: string }[]; port: number }>(`/servers/create/versions${q({ type, project: type === 'modpack' ? pack?.id : undefined })}`)
  const [picked, setPicked] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [memory, setMemory] = useState<string | null>(null)
  const [portInput, setPortInput] = useState<string | null>(null)
  const [world, setWorld] = useState<'new' | 'import'>('new')
  const [seed, setSeed] = useState('')
  const [gamemode, setGamemode] = useState('survival')
  const [difficulty, setDifficulty] = useState('normal')
  const [maxPlayers, setMaxPlayers] = useState('20')
  const [file, setFile] = useState<File | null>(null)
  const [eula, setEula] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)

  const modded = !!TYPES.find(t => t.id === type)?.modded
  const version = picked && data?.versions.some(v => v.id === picked) ? picked : data?.versions[0]?.id || ''
  const port = portInput ?? String(data?.port ?? 25565)
  const totalGb = host ? Math.floor(host.memTotal / 1024 ** 3) : 16
  const memOptions = [1, 2, 3, 4, 6, 8, 10, 12, 16, 24, 32].filter(g => g <= Math.max(1, Math.floor(totalGb * 0.75)))
  const mem = memory ?? `${memOptions.filter(g => g <= (modded ? 6 : 4)).pop() || 1}G`
  const uploadPack = type === 'modpack' && packSource === 'upload'
  const finalName = name.trim() || (type === 'modpack' ? (uploadPack ? mrpack?.name.replace(/\.mrpack$/i, '') : pack?.title) || '' : '')
  const ready = !!finalName && (uploadPack ? !!mrpack : !!version) && eula && (world === 'new' || !!file)

  const create = async () => {
    const form = new FormData()
    Object.entries({ type, project: uploadPack ? '' : pack?.id || '', version, name: finalName, memory: mem, port, seed, gamemode, difficulty, maxPlayers, eula: String(eula) }).forEach(([k, v]) => form.append(k, v))
    if (world === 'import' && file) form.append('world', file)
    if (uploadPack && mrpack) form.append('mrpack', mrpack)
    setProgress(0)
    try {
      const r = await api.upload<{ server: Server }>('/servers/create', form, setProgress)
      toast.success(`Creating ${r.server.name}…`, { description: 'Watch the install progress in the console.' })
      await reload()
      onClose()
      navigate(`/servers/${r.server.id}/console`)
    } catch (e) { errorToast(e) } finally { setProgress(null) }
  }

  return (
    <Dialog open onOpenChange={v => !v && onClose()} size="lg" icon={<Plus />} title="Create a server"
      description="SquidPanel downloads the official server software, sets it up and adds it to your panel."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!ready} loading={progress !== null} onClick={create}>Create server</Button></>}>
      <div className="space-y-6">
        <div>
          <div className="mb-2 text-[13px] font-medium">Server type</div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {TYPES.map(t => (
              <button key={t.id} type="button" onClick={() => { setType(t.id); setPicked(null) }}
                className={cn('flex items-start gap-3 rounded-xl border p-3 text-left transition-colors [&_svg]:size-4',
                  type === t.id ? 'border-brand/60 bg-brand/10' : 'border-line-strong/60 hover:border-line-strong hover:bg-overlay/40')}>
                <span className={cn('mt-0.5', type === t.id ? 'text-brand' : 'text-muted')}>{t.icon}</span>
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 text-[13px] font-semibold">{t.name}{t.modded && <span className="rounded bg-overlay px-1 text-[10px] font-medium text-muted">modded</span>}</span>
                  <span className="block text-xs leading-snug text-faint">{t.desc}</span>
                </span>
              </button>
            ))}
          </div>
          {type === 'bedrock' && <p className="mt-2 text-xs leading-relaxed text-faint">Mojang's Bedrock server has no macOS version, so this creates a Paper server with Geyser + Floodgate: Bedrock players (phones, consoles, Windows) and Java players can both join. Bedrock uses the same port number (UDP).</p>}
        </div>

        {type === 'modpack' && (
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[13px] font-medium">Modpack</span>
              <Segmented size="sm" value={packSource} onChange={setPackSource} options={[{ value: 'modrinth', label: 'Search Modrinth' }, { value: 'upload', label: 'Upload .mrpack' }]} />
            </div>
            {uploadPack ? (
              <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong bg-bg/40 px-4 py-7 text-center text-[13px] text-muted hover:border-brand/60">
                <Upload className="size-5" />
                {mrpack ? <span className="text-fg">{mrpack.name} · {bytes(mrpack.size)}</span> : 'Choose a Modrinth .mrpack file'}
                <input type="file" accept=".mrpack" hidden onChange={e => setMrpack(e.target.files?.[0] || null)} />
              </label>
            ) : <>
              <Input icon={<Search />} value={query} onChange={e => setQuery(e.target.value)} placeholder="Search modpacks (e.g. Create, All the Mods, Cobblemon)" />
              <div className="scrollbar-thin mt-2 max-h-60 space-y-1 overflow-y-auto">
                {packs.loading && !packs.data ? <Skeleton className="h-14" /> : packs.data?.hits.map(h => (
                  <button key={h.id} type="button" onClick={() => setPack({ id: h.id, title: h.title })}
                    className={cn('flex w-full items-center gap-3 rounded-lg border p-2 text-left', pack?.id === h.id ? 'border-brand/60 bg-brand/10' : 'border-transparent hover:bg-overlay/50')}>
                    {h.icon ? <img src={h.icon} alt="" className="size-9 shrink-0 rounded-md bg-overlay object-cover" loading="lazy" /> : <Package className="size-9 shrink-0 rounded-md bg-overlay p-2 text-faint" />}
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-medium">{h.title}</span>
                      <span className="block truncate text-xs text-faint">{h.description}</span>
                    </span>
                  </button>
                ))}
              </div>
            </>}
            <p className="mt-1.5 text-xs leading-relaxed text-faint">The exact Minecraft and loader versions the pack needs are installed for you, then its server-side mods are downloaded.</p>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name"><Input data-autofocus value={name} onChange={e => setName(e.target.value)} placeholder={type === 'modpack' ? finalName || 'My modpack server' : 'Survival SMP'} /></Field>
          <Field label={type === 'modpack' ? 'Pack version' : 'Minecraft version'}>
            {uploadPack ? <p className="pt-2 text-xs text-faint">Read from the .mrpack file.</p> : type === 'modpack' && !pack ? <p className="pt-2 text-xs text-faint">Pick a modpack first.</p> : loading && !data ? <Skeleton className="h-9" /> : error ? <p className="text-xs text-bad">{error}</p>
              : <Select value={version} onChange={setPicked} options={(data?.versions || []).map(v => ({ value: v.id, label: v.label }))} />}
          </Field>
          <Field label="Memory" hint={host ? `${totalGb} GB in this Mac` : undefined} help={modded ? 'Modpacks usually need 6 GB or more.' : undefined}>
            <Select value={mem} onChange={setMemory} options={memOptions.map(g => ({ value: `${g}G`, label: `${g} GB` }))} />
          </Field>
          <Field label="Port" help="Point your tunnel (e.g. playit) at this port."><Input type="number" value={port} onChange={e => setPortInput(e.target.value)} /></Field>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[13px] font-medium">World</span>
            <Segmented size="sm" value={world} onChange={setWorld} options={[{ value: 'new', label: 'New world' }, { value: 'import', label: 'Import world' }]} />
          </div>
          {world === 'new' ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Seed" hint="optional" className="sm:col-span-2"><Input value={seed} onChange={e => setSeed(e.target.value)} placeholder="Random" /></Field>
              <Field label="Game mode"><Select value={gamemode} onChange={setGamemode} options={['survival', 'creative', 'adventure', 'spectator'].map(v => ({ value: v, label: v[0].toUpperCase() + v.slice(1) }))} /></Field>
              <Field label="Difficulty"><Select value={difficulty} onChange={setDifficulty} options={['peaceful', 'easy', 'normal', 'hard'].map(v => ({ value: v, label: v[0].toUpperCase() + v.slice(1) }))} /></Field>
              <Field label="Max players"><Input type="number" min={1} max={1000} value={maxPlayers} onChange={e => setMaxPlayers(e.target.value)} /></Field>
            </div>
          ) : (
            <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong bg-bg/40 px-4 py-7 text-center text-[13px] text-muted hover:border-brand/60">
              <Upload className="size-5" />
              {file ? <span className="text-fg">{file.name} · {bytes(file.size)}</span> : 'Choose a world .zip (the folder containing level.dat)'}
              <input type="file" accept=".zip" hidden onChange={e => setFile(e.target.files?.[0] || null)} />
            </label>
          )}
        </div>

        <label className="flex cursor-pointer items-start gap-3 text-[13px] leading-relaxed text-muted">
          <Checkbox checked={eula} onChange={setEula} />
          <span>I accept the <a className="text-brand underline" href="https://aka.ms/MinecraftEULA" target="_blank" rel="noreferrer">Minecraft EULA</a>.</span>
        </label>
        {progress !== null && (file || uploadPack) && <Progress value={progress} />}
        {(type === 'forge' || type === 'neoforge') && <Callout tone="info">The {type === 'forge' ? 'Forge' : 'NeoForge'} installer runs after you click Create and can take a few minutes. Add mods from the Mods tab once it finishes.</Callout>}
      </div>
    </Dialog>
  )
}

export function CreateServerButton({ label = 'Create server', ...props }: ButtonProps & { label?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button icon={<Plus />} {...props} onClick={() => setOpen(true)}>{label}</Button>
      {open && <CreateDialog onClose={() => setOpen(false)} />}
    </>
  )
}
