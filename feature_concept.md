# Feature concept: CalCalc

CalCalc is a personal (single-user) daily log of calories and macros (protein, fat, carbs).

- Stack: Vue 3 front end, usable as a phone PWA and on desktop web; .NET 10 back end.
- Hosting: the user's own Windows PC, reached over Tailscale. How the phone reaches it is undecided. No offline mode is required.
- Problem: the current app (FKN) needs too many clicks per entry and has no desktop version. Other apps tried each had something the user disliked. Success means logging is easy enough that the user does not stop logging.
- Logging flow: Add, pick the meal (breakfast/lunch/dinner/supper), then a search field opens immediately (no "choose source" step). Results from the user's favourites/own dishes come first. The user enters grams or picks a preset portion size.
- Photo input: a camera icon inside the search field. The photo goes to a Hermes agent API endpoint (an LLM with vision, hosted locally by the user):
  - delivery food labels (name, composition, weight printed): recognize, match an existing item in the user's database or suggest adding a new one;
  - plate photos: return calories and protein/fat/carbs (per 100 g); the user enters the grams.
- Adding a new dish must take few steps (the current app's flow for this is long).
- Food data: starts from scratch; hand-typed plus AI-recognized. No import of history.
- First version shows only the daily total; no goals, charts or history views.
