# Krikbuzz Live - Project Instructions

## Project Overview
Krikbuzz Live is a live cricket match centre with AI-powered features.

## Technology Stack
- Frontend: React, Vite, Tailwind CSS
- Backend: Node.js, Express.js
- Database: MongoDB, Mongoose
- Real-time: Native WebSocket using ws
- Authentication: JWT and bcryptjs
- AI: Gemini API

## Development Rules
1. Read existing files before making changes.
2. Build the application module by module.
3. Explain important code and architectural decisions.
4. Never hardcode API keys or secrets.
5. Use environment variables for sensitive information.
6. Add proper validation and error handling.
7. Test every module before moving forward.
8. Do not rewrite working code unnecessarily.
9. Preserve all required API endpoints and event formats.

## Mandatory Requirements
- Demo match ID: demo
- Ball simulator: at least one delivery every 3 seconds.
- Persist each ball before broadcasting it.
- Every ball must have an increasing integer seq.
- WebSocket endpoint: /ws?matchId=<id>&since=<seq>
- Every ball event must use type: ball.
- Reconnecting clients must receive missed balls in sequence.
- Prediction buckets: 0-5, 6-10, 11+.
- Chat rate limit: 5 messages per 10 seconds.
- Only admins can access the simulate endpoint.
- AI commentary must never block live score updates.
- Ask Match must use verified stored data and never invent statistics.

## Working Method
For every task:
1. Explain the implementation plan.
2. Make only the requested changes.
3. Explain modified files.
4. Run relevant tests.
5. Report errors and incomplete work honestly.

Do not claim a feature is complete unless it has been implemented and tested.
