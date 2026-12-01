# New Product: Zed-Based AI Coding Agent

> Brand/product baru berbasis Zed IDE, dengan fitur & flow Loom dipindahkan ke sana.
> Loom original tetap berjalan (tidak dimodifikasi/deleted).

## Overview

### Visi
Membangun product baru berbasis Zed IDE yang menggabungkan:
- Editor + diff viewer native Zed (sudah ada di Zed)
- AI coding agent orchestration (port dari Loom)
- Provider support: Claude, Codex, Agy, OpenCode, Custom
- Task execution dengan permission approval
- Kanban task management

### Strategi: Zed Extension + Sidecar Loom (BUKAN fork penuh)

```
┌─────────────────────────────────────────────┐
│  New Product (Zed + Extension)              │
│  ┌─────────────────────────────────────┐    │
│  │  Zed Editor (Rust/GPUI)             │    │  ← editor, diff, git, terminal (native)
│  │  + Extension (Rust/WASM)            │    │  ← sidebar Kanban, chat panel, task list
│  └────────────┬────────────────────────┘    │
│               │ HTTP/JSON-RPC               │
│  ┌────────────┴────────────────────────┐    │
│  │  Loom Daemon (Bun sidecar)          │    │  ← provider orchestration, DB, task state
│  │  binary: loom-daemon (port 4318)    │    │
│  └─────────────────────────────────────┘    │
└─────────────────────────────────────────────┘
```

**Keuntungan pendekatan ini:**
- Tidak perlu fork/maintain Zed upstream.
- Backend Loom (TypeScript/Bun) tetap dipakai → tidak rewrite.
- Distribusi via Zed extension registry.
- Validasi demand sebelum investasi besar.

### Scope MVP (Phase 1-3)
**Must-have:**
- Chat dengan AI provider (Claude, Codex, Agy, OpenCode, Custom)
- Task execution dengan permission approval (ask/auto/read-only)
- Diff review (native Zed)
- Git integration (native Zed)

**Nice-to-have (Phase 4+):**
- Kanban board sidebar
- Multi-agent orchestration
- Custom agents
- Automation/scheduler

**Skip (tidak di-port):**
- Design canvas, Video studio, Site generator

---

## Phase 1: Foundation (Minggu 1-2)

### Goal
Zed extension bisa spawn Loom daemon sidecar dan komunikasi HTTP dasar berjalan.

### Tasks

#### 1.1 Setup project structure
```
new-product/                          # repo baru
├── extension/                        # Zed extension (Rust/WASM)
│   ├── Cargo.toml
│   ├── src/
│   │   └── lib.rs
│   └── extension.toml
├── sidecar/                          # Loom daemon build scripts
│   └── build.sh
├── .github/workflows/
│   └── release.yml
└── README.md
```

#### 1.2 Loom daemon sidecar
- Build Loom daemon sebagai single binary: `bun scripts/build-release.ts` dengan target yang sesuai.
- Rename binary ke `loom-daemon` (atau `newproduct-daemon`).
- Pastikan daemon bisa jalan di port terpisah (4318) agar tidak bentrok dengan Loom original (4317).
- Buat script `sidecar/build.sh`:
  ```bash
  #!/bin/bash
  cd /path/to/loom
  LOOM_PORT=4318 bun scripts/build-release.ts
  cp dist/loom-* ../new-product/sidecar/loom-daemon
  ```

#### 1.3 Zed extension scaffolding
- Buat extension dengan `cargo new --lib extension`.
- `extension.toml`:
  ```toml
  id = "newproduct"
  name = "NewProduct"
  version = "0.1.0"
  schema_version = 1
  authors = ["Your Name"]
  description = "AI coding agent with Loom orchestration"
  repository = "https://github.com/your-org/new-product"
  ```
- Implementasi minimal: extension load, spawn sidecar subprocess, health check.

#### 1.4 Sidecar lifecycle management
Di `src/lib.rs`:
```rust
// Pseudo-code
fn activate() {
    // Spawn loom-daemon as subprocess
    let daemon = Command::new("loom-daemon")
        .arg("--port").arg("4318")
        .spawn();
    // Health check loop
    // Store daemon handle for cleanup on deactivate
}
```

### Acceptance Criteria
- [ ] Zed extension bisa di-install (dev mode).
- [ ] Extension spawn `loom-daemon` subprocess saat Zed start.
- [ ] Health check ke `http://127.0.0.1:4318/api/health` berhasil.
- [ ] Saat Zed close, daemon subprocess di-terminate.

---

## Phase 2: Chat Integration (Minggu 3-4)

### Goal
User bisa chat dengan AI provider di Zed, dengan streaming response dan tool execution.

### Tasks

#### 2.1 Chat panel UI (extension)
- Buat panel/sidebar baru di Zed: "NewProduct Chat".
- Komponen:
  - Input box (multiline, dengan @mention support).
  - Message list (user/assistant, dengan markdown rendering).
  - Model selector dropdown.
  - Agent selector (optional).
  - Auto-accept toggle.

#### 2.2 HTTP client ke sidecar
Implementasi di `src/sidecar.rs`:
```rust
pub async fn send_chat(request: ChatRequest) -> Result<ChatResponse, Error> {
    let client = reqwest::Client::new();
    let resp = client
        .post("http://127.0.0.1:4318/api/chat/send")
        .json(&request)
        .send().await?;
    // Handle streaming via SSE
    Ok(resp.json().await?)
}
```

#### 2.3 Streaming response
- Sidecar mengirim SSE events: `text_delta`, `tool_call`, `tool_result`, `done`, `error`.
- Extension menerima SSE dan update UI secara incremental.
- Tampilkan tool calls dengan status (running/completed/failed).

#### 2.4 Permission approval
- Saat tool membutuhkan approval, sidecar mengirim event `permission_requested`.
- Extension menampilkan dialog/card dengan command + file target.
- User klik Allow/Deny → extension POST ke sidecar `/api/permissions/:id/decision`.

#### 2.5 Model & thinking mode selector
- Fetch catalog dari sidecar: `GET /api/models`.
- Dropdown model dengan grouping by provider.
- Thinking mode selector (low/medium/high) untuk model yang mendukung.

### Acceptance Criteria
- [ ] User bisa kirim pesan dan terima streaming response.
- [ ] Tool calls ditampilkan dengan status.
- [ ] Permission dialog muncul dan bisa di-approve/deny.
- [ ] Model selector berfungsi (ganti model mid-conversation).
- [ ] Thinking mode bisa diubah.

---

## Phase 3: Task Execution (Minggu 5-6)

### Goal
User bisa membuat task, menjalankan task, dan melihat progress di Zed.

### Tasks

#### 3.1 Task list panel
- Sidebar panel "Tasks" menampilkan daftar task dari sidecar.
- Filter by project, status (queued/running/completed/failed).
- Klik task → buka detail view.

#### 3.2 Task creation
- Command "NewProduct: Create Task" → dialog input:
  - Title, description, priority, acceptance criteria.
- POST ke sidecar `/api/tasks`.

#### 3.3 Task execution
- Tombol "Start" pada task → POST `/api/tasks/:id/start`.
- Sidecar menjalankan task via provider (Claude/Codex/Agy/etc).
- Extension menerima events: `task.started`, `task.updated`, `task.completed`, `task.failed`.
- Tampilkan progress di task list (status badge, output log).

#### 3.4 Diff review (native Zed)
- Saat task selesai, sidecar mengirim daftar file changes.
- Extension membuka Zed diff viewer untuk setiap file.
- User bisa review, accept, atau reject changes.

#### 3.5 Permission during task execution
- Saat task membutuhkan approval (ask mode), extension menampilkan permission dialog.
- Sama seperti chat permission, tapi scoped ke task run.

### Acceptance Criteria
- [ ] User bisa create task dari Zed.
- [ ] Task bisa di-start dan progress ditampilkan.
- [ ] Diff viewer Zed terbuka otomatis setelah task selesai.
- [ ] Permission dialog muncul during task execution.

---

## Phase 4: Kanban Board (Minggu 7-8)

### Goal
Kanban board tersedia di sidebar Zed untuk manajemen task.

### Tasks

#### 4.1 Kanban panel (extension)
- Sidebar panel "Kanban" dengan kolom: Backlog, In Progress, Review, Done.
- Drag-and-drop task antar kolom (atau via context menu).
- Klik task → buka detail / start task.

#### 4.2 Sync dengan sidecar
- Fetch tasks dari sidecar: `GET /api/tasks`.
- Real-time update via SSE: `task.created`, `task.updated`, `task.deleted`.
- Update posisi task: `PATCH /api/tasks/:id` dengan `position`.

#### 4.3 Task mention di chat
- Di chat input, ketik `@taskname` → autocomplete task list.
- Pilih task → task ID ditambahkan ke `taskRefs`.
- Saat send, sidecar menerima `taskRefs` dan bisa start mentioned tasks.

### Acceptance Criteria
- [ ] Kanban board tampil di sidebar.
- [ ] Drag-and-drop (atau move) task antar kolom.
- [ ] Real-time sync dengan sidecar.
- [ ] Task mention di chat berfungsi.

---

## Phase 5: Provider Management (Minggu 9-10)

### Goal
User bisa konfigurasi provider (API key, model, auth) dari Zed settings.

### Tasks

#### 5.1 Settings UI
- Command "NewProduct: Settings" → buka settings panel.
- Section: Providers (Claude, Codex, Agy, OpenCode, Custom).
- Untuk setiap provider: enable/disable, API key input, auth status, model list.

#### 5.2 Provider health check
- Indikator status: connected (green), needs auth (yellow), error (red).
- Tombol "Test connection" → ping sidecar.

#### 5.3 Model catalog refresh
- Sidecar periodically refresh model catalog dari provider.
- Extension menerima event `provider.modelsUpdated` → update dropdown.

### Acceptance Criteria
- [ ] User bisa enable/disable provider.
- [ ] API key bisa di-set dari Zed.
- [ ] Auth status ditampilkan dengan benar.
- [ ] Model catalog auto-refresh.

---

## Phase 6: Polish & Release (Minggu 11-12)

### Tasks

#### 6.1 Branding
- Nama app, icon, splash screen, About dialog.
- Welcome screen / onboarding.

#### 6.2 Onboarding wizard
- First-run: detect installed providers, guide setup.
- "Get started" flow: connect provider → create project → start chatting.

#### 6.3 Auto-update
- Extension check update dari GitHub releases.
- Sidecar auto-update (download binary baru).

#### 6.4 Release pipeline
- GitHub Actions: build Zed extension + sidecar binary untuk semua platform.
- Publish ke Zed extension registry.
- Publish sidecar binary ke GitHub releases.

#### 6.5 Documentation
- README, getting started guide, troubleshooting.
- Docs site (port dari Loom site atau baru).

### Acceptance Criteria
- [ ] App berjalan dengan branding baru.
- [ ] Onboarding wizard berfungsi.
- [ ] Auto-update berfungsi.
- [ ] Release pipeline green untuk semua platform.

---

## Sidecar API Reference (yang dipakai extension)

Extension berkomunikasi dengan Loom daemon via HTTP. Endpoint utama:

### Chat
- `POST /api/chat/send` — kirim pesan, streaming SSE response
- `GET /api/chat/sessions/:id` — get session history
- `POST /api/chat/sessions/:id/abort` — abort running turn

### Tasks
- `GET /api/tasks` — list tasks
- `POST /api/tasks` — create task
- `POST /api/tasks/:id/start` — start task execution
- `GET /api/tasks/:id` — get task detail
- `PATCH /api/tasks/:id` — update task (status, position, etc.)

### Permissions
- `GET /api/permissions` — list pending permissions
- `POST /api/permissions/:id/decision` — approve/deny permission

### Providers
- `GET /api/providers` — list providers + status
- `POST /api/providers/:id/config` — update provider config
- `GET /api/models` — list available models

### Health
- `GET /api/health` — daemon health check

---

## Extension ↔ Sidecar Communication

### Protocol
- HTTP REST (JSON) untuk request/response.
- SSE (Server-Sent Events) untuk streaming (chat response, task progress, permission requests).

### Port
- Sidecar listen di port `4318` (berbeda dari Loom original `4317`).
- Extension connect ke `http://127.0.0.1:4318`.

### Lifecycle
1. Zed start → extension activate → spawn sidecar subprocess.
2. Extension poll `GET /api/health` hingga ready.
3. User interaction → extension HTTP request ke sidecar.
4. Zed close → extension deactivate → terminate sidecar subprocess.

---

## Loom Features yang TIDAK di-port (skip)

- Design canvas (DesignCanvas.svelte)
- Video studio
- Site generator (apps/site)
- Terminal host (Zed punya terminal native)
- Canvas design model integration
- Screenshot/recording tools

---

## Referensi Loom (untuk agent yang implement)

### Key files di Loom (untuk porting)
- `apps/server/src/chat.ts` — chat routes, permission handling
- `apps/server/src/index.ts` — task routes, provider management
- `packages/providers/src/core/runtime.ts` — AgentRuntime contract
- `packages/providers/src/adapters/*.ts` — provider adapters
- `apps/web/src/components/chat/Composer.svelte` — chat UI reference
- `apps/web/src/components/ProjectsPage.svelte` — task/Kanban UI reference

### Key concepts
- **AgentRuntime**: contract untuk provider execution (createSession, prompt, wait, abort, getDiff)
- **ProviderManager**: mengelola provider adapters, model catalog, auth status
- **TaskOrchestrator**: mengelola task lifecycle (create, start, retry, cancel)
- **PermissionStore**: Agy permission system (submit, decide, pending)

---

## Risiko & Mitigasi

| Risiko | Mitigasi |
|--------|----------|
| Zed extension API terbatas | Mulai dari yang supported, iterate berdasarkan feedback |
| Build time panjang | Cache Rust target di CI, incremental build |
| Sidecar crash | Auto-restart sidecar, health check loop |
| Port conflict | Gunakan port 4318 (berbeda dari Loom 4317) |
| Upstream Zed update | Tidak fork, jadi tidak ada merge conflict |

---

## Estimasi Total

| Phase | Durasi (solo dev) | Output |
|-------|-------------------|--------|
| Phase 1: Foundation | 1-2 minggu | Extension + sidecar running |
| Phase 2: Chat | 2 minggu | Chat berfungsi di Zed |
| Phase 3: Task Execution | 2 minggu | Task bisa dibuat & dijalankan |
| Phase 4: Kanban | 2 minggu | Kanban sidebar |
| Phase 5: Provider Mgmt | 1 minggu | Settings UI |
| Phase 6: Polish & Release | 2-3 minggu | v1.0 release |
| **Total** | **~10-12 minggu** | Product baru siap |

---

## Mulai

Untuk memulai, agent harus:
1. Buat repo baru (GitHub) untuk product ini.
2. Setup Zed extension scaffolding (Phase 1.3).
3. Build sidecar binary dari Loom (Phase 1.2).
4. Implementasi health check (Phase 1.4).
5. Iterasi ke Phase 2 (chat) setelah foundation stabil.

**Jangan mulai dari fork Zed.** Mulai dari extension + sidecar. Jika extension terbukti kurang, baru pertimbangkan fork.