# School Supply Command Center

A real-time inventory app for schools to track supplies, storage locations, and reorder needs.

## What It Does

- Office staff can add/edit all supplies (name, quantity, unit, location, reorder level, notes)
- Teachers can check out items (subtract stock) or restock items in one click
- Everyone sees updates in real time (no page refresh required)
- Low-stock items are highlighted and auto-listed in **Order Radar**
- Full activity feed shows who changed what and when
- "Where Things Are" groups supplies by storage location

## Run Locally

```bash
python3 server.py
```

Then open [http://localhost:3000](http://localhost:3000)

## Data Storage

- Inventory is persisted in `data/store.json`
- To store data elsewhere:

```bash
DATA_FILE=/absolute/path/to/store.json python3 server.py
```

## Deploy Online (Render Example)

1. Push this project to GitHub.
2. In Render, create a new service from this repo.
3. Render can auto-detect `render.yaml` in the repo root and apply settings automatically.
4. If configuring manually, use:

```bash
python3 server.py
```
5. Add a persistent disk and set:

```bash
DATA_FILE=/opt/render/project/data/store.json
```

You will get one shareable school URL where office and teachers can update inventory together in real time.

## Project Structure

- `server.py`: backend API + real-time event stream + static hosting
- `public/index.html`: app UI
- `public/styles.css`: responsive styles
- `public/app.js`: frontend logic + API + live sync
- `data/store.json`: persisted inventory/activity
