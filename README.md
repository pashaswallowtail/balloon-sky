# Balloon Sky

One balloon, one note.

A single-file WebGL sky where anyone can release a balloon — text, photo or a doodle —
and read the ones other people let go. Built on Supabase (Auth + one JSON row through a
single guarded RPC).

| file | what it is |
| --- | --- |
| `index.html` | the sky (also at `balloon-sky.html`, an identical mirror) |
| `admin.html` | the white-glass console: posts, users, accounts, reports, announcements, audit, tools |

Open the sky, tap a balloon, read it. Anonymous visitors can release balloons, like, save
and comment; signing up keeps those balloons under your name.

The deployable copies are byte-identical to the ones published through the app host; both
are generated from the same source.
