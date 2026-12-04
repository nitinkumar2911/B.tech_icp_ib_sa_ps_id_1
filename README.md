# GitFolio AI

GitFolio AI is a full-stack project that turns a public GitHub profile into a developer portfolio and an ATS-friendly resume.

Enter a GitHub username and the app gathers public profile and repository information. It ranks projects, creates short descriptions and tags, and lets the user choose a portfolio design.

## What You Can Do

- Preview a public GitHub profile without signing in
- Generate a portfolio using AI-assisted text
- Rank projects using stars, activity, README quality, and other factors
- Edit profile text and project details
- Choose Minimal, Bento, or Terminal portfolio templates
- Download an ATS-friendly PDF resume
- Publish a portfolio at a public link
- Sync updated GitHub data without replacing manual edits
- Use an admin panel to view users, quotas, and published portfolios

## Technology Used

### Frontend

- Next.js
- React
- TypeScript
- Tailwind CSS
- Recharts
- React PDF

### Backend

- Node.js
- Express
- MongoDB with Mongoose
- JWT authentication
- GitHub API through Octokit
- Google Gemini for generated text

## Project Structure

```text
client/
  src/app/        Pages, login, editor, preview, and public routes
  src/components/ Portfolio templates, charts, and PDF generator
  src/types/      Shared TypeScript types

server/
  src/models/     Database models
  src/routes/     API routes
  src/services/   GitHub, AI, scoring, generation, and sync logic
  scripts/seed.js Demo data creator
```

## Setup

You need Node.js, npm, MongoDB, and Git installed.

### 1. Configure the backend

Copy the example environment file:

```bash
cd server
copy .env.example .env
```

Set these values in `server/.env`:

```text
PORT=5000
CLIENT_URL=http://localhost:3000
MONGO_URI=mongodb://127.0.0.1:27017/github_portfolio
JWT_SECRET=your_private_random_secret
GITHUB_APP_TOKEN=your_github_token
GEMINI_API_KEY=your_gemini_api_key
```

`GITHUB_APP_TOKEN` and `GEMINI_API_KEY` are optional for some limited use cases, but they are recommended for normal API access and AI-generated text.

### 2. Configure the frontend

Copy the example environment file:

```bash
cd ../client
copy .env.local.example .env.local
```

The default frontend API setting is:

```text
NEXT_PUBLIC_API_URL=http://localhost:5000/api/v1
NEXT_PUBLIC_APP_URL=http://localhost:3000
```

## Run the Project

Open two terminals.

In the first terminal, start the backend:

```bash
cd server
npm install
npm run seed
npm run dev
```

In the second terminal, start the frontend:

```bash
cd client
npm install
npm run dev
```

Open `http://localhost:3000`.

## Demo Accounts

These accounts are created by the seed script:

| Account | Email | Password |
| --- | --- | --- |
| Admin | `admin@demo.com` | `Admin@123` |
| Minimal template | `creator1@demo.com` | `Demo@123` |
| Bento template | `creator2@demo.com` | `Demo@123` |
| Terminal template | `creator3@demo.com` | `Demo@123` |

Change demo passwords before deploying the project.

## Main Features

- **GitHub import:** Reads public profile details, repositories, languages, and README summaries.
- **Smart project ranking:** Scores repositories using popularity, recent activity, README quality, homepage, and topics.
- **AI writing:** Uses Gemini to create a headline, short bio, and project descriptions.
- **Portfolio editor:** Lets users change text, reorder projects, hide projects, and switch themes.
- **Safe syncing:** Keeps text that the user has manually edited.
- **Public pages:** Displays published portfolios with social preview metadata.
- **Resume export:** Generates a one-page PDF in the browser.

## Useful API Routes

| Route | Purpose |
| --- | --- |
| `POST /api/v1/auth/register` | Create an account |
| `POST /api/v1/auth/login` | Sign in |
| `POST /api/v1/preview` | Preview a GitHub portfolio |
| `POST /api/v1/generations` | Start portfolio generation |
| `GET /api/v1/portfolios/me` | Read the signed-in user's portfolio |
| `PATCH /api/v1/portfolios/me` | Save portfolio changes |
| `POST /api/v1/portfolios/me/sync` | Sync GitHub data |
| `POST /api/v1/portfolios/me/publish` | Publish a portfolio |
| `GET /api/v1/public/portfolios/:slug` | Open a public portfolio |

## Development Notes

- GitHub snapshots are cached for 24 hours.
- Public preview requests are limited.
- Keep real API keys and database passwords private.
- Do not commit `.env` or `.env.local` files.
