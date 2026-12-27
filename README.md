# TA-Grading-Helper-System (TA-GHS)

A local-first full-stack web application designed to help TAs extract, verify, compile, execute, and grade both **Java coding assignments** and **handwriting / written exercises** from Mango Canvas. All assignment configs, grades, notes, and student artifacts persist locally in JSON files under the gitignored `workspace/` directory.

---

## User Flow

```mermaid
flowchart TD
    A["Assignment Directory (Landing Page)"] --> B["Optional: Save Read-Only Mango Canvas Token"]
    A --> C["Filter by Course / Search Name, Course, or Note"]
    A --> D["Add / Edit / Delete Assignment Card Notes"]
    A --> E["Create New Assignment"]

    E --> F{"Choose Assignment Type"}
    F -- "Coding (Java)" --> G["Configure Due Date, Max Score, Expected Output, Reference CSV, CLI Args, stdin & Prompt Separation"]
    F -- "Handwriting / Written" --> H["Configure Due Date, Max Score & Optional Answer Key (Text + PDF/Images)"]

    G --> I{"Choose Ingestion Mode"}
    H --> I
    I -- "Pull from Mango Canvas (Read-Only GET)" --> J["Select Course & Assignment (or Paste URL) -> Download & Record SHA-256 Provenance"]
    I -- "ZIP / Unzipped Folder Upload" --> K["Extract Archives Recursively & Clean OS/IDE Artifacts"]

    J --> L{"Assignment Type?"}
    K --> L

    L -- "Written" --> M["Mark Submitted as PENDING & Unsubmitted as MISSING"]
    L -- "Coding" --> N["Auto-Clean Canvas Suffixes, Reconstruct Packages & Detect Enclosing Main Class"]
    N --> O["Compile (javac) & Detect Status"]

    O -- "COMPILE_ERROR / NO_MAIN" --> P["Compile & Fixing Triage"]
    P --> P1["Edit Code / Rename .java Tab / Copy All Code -> Re-evaluate"]
    P --> P2["Mark FIXING with Deadline (Auto ZERO_LATE if Expired)"]
    P --> P3["Upload Resubmission -> Re-ingest & Re-evaluate"]
    P1 --> Q["Run in Timeout-Protected Sandbox (CSV Anti-Tamper + Sanitized stdin)"]
    P3 --> Q

    O -- "COMPILED" --> Q
    Q --> R["Separate Interactive Prompts & Auto-Grade (Exact Match -> CORRECT + Late Tier; Else -> PENDING)"]

    M --> S["Grading Workspace"]
    R --> S

    S --> S1["Coding: Side-by-Side Diff (Clean Output / Raw Stdout), Terminal Transcript, Java Tabs, Rename & Copy All Code, Screenshots, CSVs"]
    S --> S2["Written: Student Answer (Left) vs Answer Key (Right) with PDF Viewer, Rotation & Zoom"]
    S1 --> T["Enter Score & Comment (PENDING -> REVIEWED) + Late Penalty (-25% / -50%)"]
    S2 --> T
    T --> U["Copy Score & Comment to Mango Canvas -> Mark Checked & Next (Ctrl+Enter)"]
```

---

### Step-by-Step Workflow

1. **Assignment Directory & Organization (Landing Page)**
   - View all local assignments with course badges, last edit time, due date, student count, and `%` of **Canvas Checked** progress.
   - Filter assignments using the **Course** pill bar (`All Courses`, each course with counts, `No Course`) or by clicking a card's course badge.
   - Search across assignment names, course names, and notes.
   - Attach, edit (`Ctrl+Enter` / `Cmd+Enter` to save, `Escape` to cancel), or delete grading progress notes directly on each assignment card without opening it.
   - Save your **Mango Canvas personal access token** once (stored locally in gitignored `workspace/canvas-credentials.json`, strictly read-only `GET` requests).

2. **Create & Ingest an Assignment**
   - Choose **Coding (Java)** or **Handwriting / Written Exercise**.
   - **Due Date:** Uses 24-hour format with relative quick-subtract buttons (`-1d`, `-2d`, `-3d`, `-7d`).
   - **Ingestion Options:**
     - **Pull from Mango Canvas (Recommended):** Pick a Course & Assignment (or paste an assignment URL) to fetch submissions directly by Canvas `user_id` with zero filename-matching ambiguity, cross-origin S3 token stripping, `MISSING` detection for unsubmitted students, and SHA-256 `provenance.json` manifests.
     - **ZIP or Unzipped Folder Upload:** Recursively extracts nested `.zip` / `.rar` / `.tar.gz` archives and strips OS/IDE junk (`__MACOSX`, `.DS_Store`, `.idea`, `.vscode`, `*.class`, `bin/`, `target/`). Optionally link a Canvas URL to sync exact submission timestamps.
   - **Coding Settings:** Expected `stdout`, optional authoritative reference `.csv` (anti-tamper injection), CLI arguments, simulated `stdin` input (auto-trims trailing spaces/tabs per line, includes a live line-count preview + **`+ Blank <Enter> line`** button), and **`Separate interactive stdin prompts from final output before comparing`** (enabled by default whenever `stdin` is non-empty).
   - **Written Settings:** Optional **Answer Key** text/rubric and uploaded PDF/image files.

3. **Automated Processing**
   - **Duplicate Suffix & Class Normalization:** Strips Mango Canvas duplicate counters (e.g. `Tutorial3(1).java`, `Tutorial3 (2).java`, `Main-2.java`), names sandbox files after any declared `public class`, and detects the true enclosing `class` containing `main(String[])`.
   - **Sandboxed Execution (Coding):** Compiles with `javac`, injects the authoritative `.csv`, feeds sanitized `stdin` line-by-line, terminates infinite loops at `timeoutMs`, and separates repeated `System.out.print()` input prompts into `interactiveTranscript` while isolating `cleanStdout`.
   - **Auto-Evaluation & Late Judgement:** Exact normalized match marks `CORRECT` with automatic late penalties (`-25%` for ≤ 1 week late, `-50%` for > 1 week late); mismatches, runtime errors, and timeouts go to `PENDING`.

4. **Compile & Resubmission Triage (`COMPILE_ERROR` / `NO_MAIN` / `FIXING`)**
   - Inspect `compileStderr` alongside the student's `.java` files.
   - **Fix directly:** Edit source code, inline **Rename** `.java` tabs (pencil icon or double-click) with immediate re-compilation/re-evaluation, or click **Copy All Code** for external review/AI debugging.
   - **Reject & Mark Fixing:** Set a `FIXING` resubmission deadline (automatically transitions to `ZERO_LATE` with score `0` if expired).
   - **Upload Resubmission:** Ingest replacement files for a single student and re-evaluate immediately.

5. **Grading Workspace & Mango Canvas Sync**
   - **Coding Mode:** Side-by-side expected vs. actual diff with **`Clean Output` / `Raw Stdout`** toggle, collapsible `stderr`/timeout diagnostics, **Interactive Input / Terminal Transcript** tab, syntax-highlighted Java source tabs with inline rename, **`Edit & Re-run`**, **`Copy All Code`**, screenshots, and CSV anti-tamper info.
   - **Written Mode:** Side-by-side view with the **Student Answer** (PDFs, rotatable/zoomable handwritten photos, Canvas text entries, URLs, or `MISSING` notice) on the **left** and the **Answer Key** (text + PDF/images) on the **right**.
   - **Evaluation & Sync Dock:** Adjust status, late penalty tier, score (`0`, Half, Full), and feedback using quick comment chips. Saving a score on a `PENDING` student automatically moves them to `REVIEWED`. Copy the score and comment to Mango Canvas, then press **`Mark Checked & Next` (`Ctrl+Enter`)** to advance through the queue.

---

## Quick Start

### Prerequisites
- **Node.js** v20+ and **pnpm**
- **JDK 17+** (`javac` and `java` available on `PATH`)

### Commands
```bash
pnpm install        # Install workspace dependencies
pnpm dev            # Run backend (port 3001) + frontend dev server
pnpm typecheck      # Typecheck server and client
pnpm build          # Build production bundles
pnpm test           # Run server and client Vitest suites
```

---

## Roughly Designed Activity Diagram (Original Design)
<img width="1708" height="5288" alt="image" src="https://github.com/user-attachments/assets/0c064cbe-0f4a-474b-996e-3a8cf573dcd9" />
