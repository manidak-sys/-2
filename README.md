# Mochi-Puff Studio — 3D GPU Fur Simulation & Student Q&A

Interactive 3D WebGL2/GPGPU fur physics and Marschner hair shading simulation for **Mochi-Puff**, paired with a grounded **Student Q&A (ถาม-ตอบนิสิต)** assistant and **Talking Video Studio**.

## Features

- **3D GPU Fur Simulation**: Interactive 60k-strand GPGPU fur physics, customizable coat presets, hair shading controls, and multiple environments (`Studio`, `Cloud Sky`, `Cozy Desk`, `AR View`).
- **Student Q&A (Grounded Reference Assistant)**:
  - Add, paste, or upload reference documents (`.txt`, `.md`, `.csv`, `.json`, `.log`) stored locally in the browser.
  - Answers student questions strictly based on the provided documents with inline document citations (`[Title] "quote"`), and clearly reports when requested details are not present in the provided materials.
  - Supports Thai and English questions with optional **Auto-speak** or on-demand voice playback.
- **Talking Video Studio**: Lip-synced 3D mouth animation driven by AI speech or uploaded/recorded audio, with subtitle burn-in and `16:9`, `9:16`, or `1:1` video export.

## Prerequisites

- Node.js 20+ (or Bun)
- A Gemini API key (`GEMINI_API_KEY`) for server-side Q&A (`/api/qa`), script writing (`/api/script`), and voice synthesis (`/api/tts`).

## Local Setup

```bash
npm install
cp .env.example .env
# Set GEMINI_API_KEY in .env
npm run dev
```

Open `http://localhost:3000`.

## Scripts

- `npm run dev` — Start Express + Vite development server on port `3000`
- `npm run build` — Build production frontend bundle (`dist/`)
- `npm start` — Run server (`tsx server.ts`)
- `npm run lint` — TypeScript check (`tsc --noEmit`)
- `npm test` — Run unit tests (`src/lipSync.test.ts`, `src/qaKnowledge.test.ts`)

## Publish to GitHub

1. **From AI Studio**: Click the **GitHub** icon in the top toolbar to connect your GitHub account and save/push this project directly to a repository.
2. **Or via Git CLI** after downloading/exporting the project:
   ```bash
   git remote add origin https://github.com/<your-username>/<repo-name>.git
   git push -u origin main
   ```
