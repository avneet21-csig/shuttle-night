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

The database enforces these rules (`supabase/schema.sql`), not just the screens.

## Set up from scratch

1. Create a Supabase project. In SQL Editor, run `supabase/schema.sql` once.
2. In Authentication > Sign In / Providers > Email, turn off **Confirm email**. Supabase's built-in sender only reaches the project's own team, so players would never get the email. Organiser approval is what lets people in.
3. Put the Project URL and publishable key in `config.js`. Both are designed to be public. Never commit a secret key or the database password.
4. In GitHub, Settings > Pages, deploy from the `main` branch, root folder.
5. Sign up in the app, then run this in SQL Editor with your email and player name:

   ```sql
   select private.make_organiser('you@example.com', 'Your player name');
   ```

## Password resets

Without an email sender, reset a login by deleting it in Supabase (Authentication > Users). The player signs up again and an organiser links them to the same player. Their history is kept.

For self-service resets, add a custom SMTP sender in Supabase, set the Site URL to the app's address, then set `emailResets: true` in `config.js`.

## Good to know

- Supabase pauses free projects after about a week without activity. Resume it from the dashboard. Data is kept.
- The free plan has no automatic backups.
- Keep player names, ratings and results out of this repository. It is public.
