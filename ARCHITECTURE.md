# Krikbuzz Live - System Architecture

## Overview

Krikbuzz Live uses a client-server architecture.

## Main Components

### Frontend
React + Vite + Tailwind CSS.

Responsibilities:
- Display live scoreboard.
- Display ball-by-ball feed.
- Show predictions and leaderboard.
- Provide fan chat.
- Provide Ask the Match interface.

### Backend
Node.js + Express.js.

Responsibilities:
- Authentication and authorization.
- Match management.
- Ball simulation.
- Score calculations.
- Prediction management.
- Chat moderation.
- AI integration.
- WebSocket communication.

### Database
MongoDB with Mongoose.

Stores:
- Users
- Matches
- Ball deliveries
- Predictions
- Chat messages

### Real-time Communication
Native WebSocket using ws.

The backend broadcasts each persisted ball to connected clients.

### AI Services
Gemini API.

Used for:
- Ball commentary.
- Match questions and answers.
- Chat moderation.

## Ball Processing Flow

1. Simulator generates a delivery.
2. Backend calculates score changes.
3. Backend persists the delivery in MongoDB.
4. Backend broadcasts the delivery using WebSocket.
5. Frontend updates the live scoreboard.
6. AI commentary is generated asynchronously.

## Deployment Plan

- Frontend: Vercel
- Backend: Render
- Database: MongoDB Atlas
- AI: Gemini API
