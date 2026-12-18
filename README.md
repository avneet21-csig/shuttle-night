# Shuttle Night

Web app for a weekly badminton doubles group: attendance, balanced team draws, live scores, knockouts and player records.

Plain HTML, CSS and JavaScript on GitHub Pages. Supabase handles logins and data. There is no build step.

## Who can do what

| | Signed out | Waiting for approval | Player | Organiser |
|---|---|---|---|---|
| See nights, scores, ratings | No | No | Yes | Yes |
| Set own attendance, enter scores | No | No | Yes | Yes |
| See emails, approve members | No | No | No | Yes |
| Draw teams, change ratings, finish a night | No | No | No | Yes |
| See own money owing | No | No | Yes | Yes |
| See and add money for everyone | No | No | Only if in charge of money | Yes |

The database enforces these rules (`supabase/schema.sql`), not just the screens.

## Set up from scratch

1. Create a Supabase project. In SQL Editor, run `supabase/schema.sql` once.
2. In Authentication > URL Configuration, set the Site URL to the app's address. In Authentication > Emails > SMTP Settings, add your own email sender. Supabase's built-in sender only reaches the project's own team, so players can't confirm their email without one.
3. Put the Project URL and publishable key in `config.js`. Both are designed to be public. Never commit a secret key or the database password.
4. In GitHub, Settings > Pages, deploy from the `main` branch, root folder.
5. Sign up in the app, then run this in SQL Editor with your email and player name:

   ```sql
   select private.make_organiser('you@example.com', 'Your player name');
   ```

## Roles

The owner is the account set up with `private.make_organiser`. Only the owner assigns roles (Manage > Members and roles) and reads the activity log. Organisers run everything else, so one can cover while the owner is away, but they can't change the owner or another organiser.

## How a player joins

1. They sign up with their name, email and a password, and open the link emailed to them.
2. An organiser approves them in Manage and links them to a player.
3. At first sign-in the app asks "Are you Jay?". They confirm, or say no and send the right name back to the organiser.

They can't reply or enter scores until their name is confirmed.

## Password resets

Without an email sender, reset a login by deleting it in Supabase (Authentication > Users). The player signs up again and an organiser links them to the same player. Their history is kept.

For self-service resets, once the SMTP sender works, set `emailResets: true` in `config.js`.

## Good to know

- After changing a script, the stylesheet or config.js, bump the `?v=` number in `index.html` so phones load the new files together.
- Supabase pauses free projects after about a week without activity. Resume it from the dashboard. Data is kept.
- The free plan has no automatic backups.
- Keep player names, ratings and results out of this repository. It is public.
