# Nucleus — Multi-Business AI Operations Prototype

A standalone working prototype of **Nucleus**: one system that runs daily tasks across multiple businesses (`Company A`, `Company B`, and custom workspaces) with isolated data, human-in-the-loop approvals, and Chief of Staff proof verification.

## Requirements
- **Node.js v24+** (uses built-in `node:sqlite` and `fetch` — zero `npm install` required)
- **Groq API Key** (free tier) + optional **Tavily API Key** for live Research Agent URLs

## Quick Start
1. Copy `.env.example` to `.env` and add your API keys:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Start the server:
   ```powershell
   npm start
   ```
3. Open **http://localhost:3000** in your browser.

## Demo Walkthrough (All 3 Brief Flows)
Use the **Demo Presets ▾** menu in the top-right or type directly in **Ask Chief of Staff**:

1. **Flow 1 (Voyage → GHL Pipeline):**
   - Submit: `Set up a sales pipeline for the January campaign` (`Stages: New Lead, Contacted, Booked, Won, Lost`).
   - Check **GHL CRM** to view the 5-stage Kanban board (supports drag-and-drop, stage renaming, and reordering).
2. **Flow 2 (Owner → Missing Details → Approval → Meeting):**
   - Ask: `Schedule a kickoff call with Maria on Friday.`
   - Operations asks for missing details → reply: `2 PM, 30 minutes, maria@example.com`
   - Click **Approve & Send** in *Waiting for approval* → check **Inbox & Cal**.
3. **Flow 3 (Multi-Agent Email → Lead Check → CRM + Draft):**
   - Run `Read the most recent email. If it is a lead, save it.`
   - Review/edit the drafted reply in *Waiting for approval* and click **Approve & Send**.
   - Test **Newsletter** via *Demo Presets ▾* → confirms `Not a lead. No contact created.`
4. **Isolation & Governance:**
   - Switch to **Company B** in the top bar — Company A's pipelines, contacts, emails, and agents are completely isolated.
   - Use **AI Workforce** to train, add, edit, pause, or scope **Allowed Tools** per agent.

