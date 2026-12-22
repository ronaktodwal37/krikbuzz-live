# Krikbuzz Live - API Contract

## Base URL
/api

## 1. Health Check
GET /api/health

Response:
{
  "status": "ok"
}

## 2. Authentication

POST /api/auth/signup

Request:
{
  "email": "user@example.com",
  "password": "password123",
  "name": "Demo User"
}

Response:
{
  "token": "...",
  "user": {}
}

POST /api/auth/login

Request:
{
  "email": "user@example.com",
  "password": "password123"
}

Response:
{
  "token": "...",
  "user": {}
}

Protected routes must use Bearer token authentication.

## 3. Matches

GET /api/matches

GET /api/matches/:id/balls?since=<seq>

Response:
{
  "balls": []
}

Return every ball with seq greater than the supplied sequence.

## 4. WebSocket

Endpoint:
/ws?matchId=<id>&since=<seq>

Every ball event must follow this structure:

{
  "type": "ball",
  "seq": 1
}

Sequence numbers must increase.

Reconnect must replay missed balls in ascending sequence order before continuing live updates.

## 5. Predictions

POST /api/matches/:id/predictions

Request:
{
  "innings": 1,
  "over": 5,
  "bucket": "6-10"
}

Allowed buckets:
- 0-5
- 6-10
- 11+

One prediction per fan per over.
Predictions lock when the over starts.

Scoring:
- Exact bucket: 10 points
- Adjacent bucket: 3 points
- Otherwise: 0 points

## 6. Leaderboard

GET /api/matches/:id/leaderboard

## 7. Fan Chat

POST /api/matches/:id/chat

Request:
{
  "text": "Great shot!"
}

Rate limit:
5 messages per 10 seconds.

AI moderation must block abusive messages with HTTP 422.

## 8. Ask the Match

POST /api/matches/:id/ask

Request:
{
  "question": "How many runs has the team scored?"
}

Response:
{
  "answer": "..."
}

Answers must use verified stored match data.
Do not invent statistics.

## 9. Simulator

POST /api/matches/:id/simulate

Admin-only endpoint.

## Important Rules
- Demo match ID must be demo.
- At least one delivery every 3 seconds.
- Persist every delivery before broadcasting.
- Every ball must have a unique increasing seq per match.
- Live score updates must not wait for AI commentary.
