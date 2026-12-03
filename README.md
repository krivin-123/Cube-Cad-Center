# Cube Cad Center

CAD and BIM training website with an Express API and Vercel hosting.

## Frontend preview

Use Node.js 24 and run `npm ci`, then `npm run preview`. Open
http://127.0.0.1:4173. This isolated preview serves the public pages and intentionally
returns an unavailable response for booking APIs; it does not open the database.

Run `npm run test:frontend` for script syntax, local links/assets, and booking UI
regressions (offline recovery, HTTP failure, and out-of-order availability responses).
`npm run build` validates the public output; no runtime Tailwind compilation is needed.

## Deployment

Import this repository into Vercel using the repository root. `vercel.json` sets
the build command to `npm run build` and the static output to `public`; `api/index.js`
continues to provide the Express API. Node.js 24 is required.

For the existing linked project, run `npx vercel` to create a preview deployment.
After verifying that deployment, `npx vercel --prod` publishes to the production domain.
Keep application configuration in Vercel environment settings, using `.env.example`
as a reference. Do not commit `.env`, `.vercel`, databases, exports, or credentials.
Preview and production need their own configured environment scopes.

Full server startup (`npm start`) requires a real `SECRET_KEY` or `JWT_SECRET` and
the existing Firebase/account settings. A frontend build passing does not verify
email delivery, authentication, or durable appointment storage. Verify those with
an authorized test account before promoting to production. SQLite in a serverless
temporary directory is not durable; retain and verify the existing Firestore setup.

## UI release

The `fix/frontend-ux-release` branch includes the existing local cleanup work and
the November 2026 accessibility and responsive-layout fixes. It preserves the
orange-and-white brand, removes redundant sections and placeholder links, connects
course cards to syllabus modules, adds course counseling links, and makes dialogs,
FAQs, and mobile navigation keyboard accessible.

Availability failures now show a retry action instead of fabricated open slots.
Older responses cannot overwrite a newly selected date. Shared frontend styles
and dialog behavior live in `public/assets/css/ux.css` and `public/assets/js/ux.js`.

No course fees, durations, testimonials, or instructor credentials have been invented.
Add verified business details when available.

## Programs content

The Programs menu, featured cards, catalog and five program pages are generated
by `scripts/build-programs.cjs` from `content/programs.json`. Edit that data file,
then run `npm run build`. The file records the official reference URLs and the
content verification date. `content/program-page.html` is the shared page template.
Keep generated HTML committed so the site also works without client JavaScript.

The homepage features Architectural Design, Mechanical Design and BIM. The full
catalog on Explore groups **5 discipline programs + 17 software courses** (22 learning
options). Each of the 5 disciplines maintains its source course grouping (Architecture 4,
Interior 6, BIM 8, Mechanical 9, HVAC / MEP 3), while each of the 17 software entries
renders its dedicated syllabus page under `public/courses/<slug>.html` (Solidworks Training
presents the combined SolidWorks, Creo, Inventor & Fusion 360 curriculum; Photoshop retains
its contextual topics within Interior Design without a separate catalogue page).

## Course Illustrations Provenance

The 44 responsive WebP assets under `public/assets/images/programs/` (600px and 1200px)
are AI-generated conceptual illustrations (`content/image-manifest.json`). They are not
photographs of the institute, student work, official software screenshots, or
engineering-certified diagrams, and are restricted to course cards and syllabus headers.
