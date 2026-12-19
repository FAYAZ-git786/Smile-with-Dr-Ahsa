# SmileCare — Clinic Management System

A full-stack **Node.js (Express) + PostgreSQL** patient record, appointment scheduling, treatment catalog, billing, and installment payment management system built for **Smile With Dr. Asha Dental & Skin Clinic** (`Clifton Centre, Block 5, Clifton, Karachi`).

## Features
- **Dashboard**: Live clinic KPIs (total patients, today's scheduled visits, active treatment plans, total payments received, outstanding balance, and open invoices) plus quick appointment status updates and recent receipts.
- **Patients Directory**: Register, search (name, patient ID, phone, email), edit, and view complete patient profiles with medical alerts, appointments, treatment plans, and invoices.
- **Appointments**: Book visits, assign doctors/services, filter by date/status/search, and update visit status (`Scheduled`, `Confirmed`, `Completed`, `Cancelled`, `No Show`).
- **Treatment & Services Catalog**: Manage standard dental & skin procedures with codes, categories, default fees, and durations.
- **Treatment Plans & Automatic Invoicing**: Create patient treatment plans (with optional catalog auto-fill and discounts); each plan automatically generates a tracked invoice (`INV-YYYY-XXXX`).
- **Installment Payments & Printable Receipts**: Record installment payments (`Cash`, `Bank Transfer`, `Card`, `JazzCash / EasyPaisa`, `Other`), automatically issue numbered receipts (`RCP-YYYY-XXXX`), recalculate invoice statuses (`Unpaid` / `Partial` / `Paid`), and print invoices or receipts.
- **REST API (`/api/v1`)**: Full JSON API endpoints for patients, appointments, catalog services, treatments, invoices, payments, and health checks.

## PostgreSQL Database Schema
Defined in [db/schema.sql](db/schema.sql):
1. `treatment_catalog`
2. `patients`
3. `appointments`
4. `treatments`
5. `invoices`
6. `payments`

## Setup & Run
1. Install **Node.js 20+** and **PostgreSQL 14+**.
2. Create a PostgreSQL database (for example `smilecare_db`).
3. Copy `.env.example` to `.env` and configure your PostgreSQL connection:
   ```env
   PORT=5000
   DATABASE_URL=postgresql://postgres:yourpassword@localhost:5432/smilecare_db
   ```
4. Install dependencies:
   ```bash
   npm install
   ```
5. Apply the database schema and load standard clinic services into `treatment_catalog`:
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
6. Start the server:
   ```bash
   npm start
   ```
7. Open `http://127.0.0.1:5000` in your browser.

## Key Endpoints
- Web UI: `/`, `/patients`, `/appointments`, `/catalog`, `/invoices`, `/payments`, `/health`
- REST API: `/api/v1/health`, `/api/v1/dashboard`, `/api/v1/patients`, `/api/v1/appointments`, `/api/v1/catalog`, `/api/v1/invoices`, `/api/v1/payments`
