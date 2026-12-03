# ShipHub Shipping Management

A small shipping-order management app with an in-memory Node.js HTTP API and a React, Vite, and TypeScript frontend.

## Requirements

- Node.js 20.6 or newer
- npm

## Setup

```sh
npm install
npm install --prefix client
cp .env.example .env
cp client/.env.example client/.env
```

The root `.env` controls the API server:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | HTTP server bind address |
| `CLIENT_ORIGIN` | `http://localhost:5173` | Allowed development frontend origin |

`client/.env` may define `VITE_API_BASE_URL`; it defaults to an empty value, so requests use the Vite development proxy or the same-origin production server.

## Run locally

```sh
npm run dev
```

This starts the API at `http://localhost:3000` and the Vite frontend at `http://localhost:5173`. To run either process by itself, use `npm run dev:server` or `npm run dev:client`.

## Build and production

```sh
npm run build
npm start
```

The production server serves the built frontend when `client/dist` exists, as well as the API. Open `http://localhost:3000`.

## API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/orders` | List all shipping orders |
| `GET` | `/orders/:id` | Retrieve one shipping order |
| `POST` | `/orders` | Create an order |

Create-order JSON requires non-empty `customerName`, `origin`, and `destination` strings; ISO dates `shipmentDate` and `estimatedDelivery`; a positive integer `packageCount`; and a positive numeric `weightKg`. Newly created orders start with `Pending` status. Validation errors return `400` JSON responses; an unknown order returns `404`.

Orders are stored in memory and reset to the sample data whenever the API process restarts. This project is intended as a starter/demo, not durable production storage.

## Tests

```sh
npm test
```

The API tests use Node's built-in test runner and exercise listing, detail lookup, creation, and invalid input handling.
# pluginhive-shiphub-nanthakumar
