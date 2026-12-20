# ShipHub — Complete end-to-end architecture

## 1. Project overview

ShipHub lets Admins manage sellers, carriers, and orders. Sellers create and fulfill their own orders, compare authorized quotes, generate labels and manifests, and follow shipment progress. The Order Service handles authentication, commands, fulfillment, and the seller dashboard read model. The Tracking Service consumes tracking and document jobs, maintains its processing ledger and document index, and stores documents in private S3. Carrier Mock supplies the carrier API implemented in this repository.

This document follows the current checkout. The [module architecture](architecture.md), [operations runbook](operations.md), and [Day 38 projection evidence](iteration-9.md#day-38-order-status-dashboard) provide supporting detail.

## 2. Technology stack overview

| Layer | Implemented technologies | Responsibility |
| --- | --- | --- |
| Browser | React, TypeScript, Vite, Context, Fetch, Web Crypto, Socket.IO client, React Toastify | Session state, Admin and Seller views, REST and GraphQL requests, validation feedback, and document display |
| Public API | Node.js, Express, GraphQL.js, Socket.IO, JWT, bcryptjs | Authentication, authorization, reference administration, order commands, fulfillment, and dashboard queries |
| Data | MongoDB via Mongoose, two PostgreSQL databases via `pg`, optional Redis | Orders, shipments, user accounts, status projection, references, tracking ledger, document index, and rate cache |
| Messaging and storage | AWS SDK v3, SQS, S3, HMAC webhooks, CloudFormation | Event intake, background processing, retries, document storage, and infrastructure |
| Observability and delivery | Structured logs, OpenTelemetry, Jaeger, Prometheus, Grafana, CloudWatch, Docker Compose, GitHub Actions | Diagnostics, service checks, monitoring, local stack, and CI verification |

## 3. Existing functionality vs. proposed enhancements

| Status | Capability |
| --- | --- |
| Existing | Shared Admin/Seller login, temporary-password setup, role controls, order management, carrier administration, seller carrier assignments, and scoped rate shopping |
| Existing | Carrier Mock quotes, label creation, and simulated tracking events. MongoDB-backed manifest generation, manual pickup confirmation, and manual shipment milestones |
| Existing | Optional SQS processing, Tracking PostgreSQL ledger, private S3 documents, seller-scoped Socket.IO, and the CQRS seller order list |
| Partially implemented | Admin provisioning is the browser flow. The public registration API also provisions sellers. See sections 5 and 15 |
| Partially implemented | `hasRateIntegration` identifies a supported code. Carrier CRUD validates metadata and does not test a connection to a carrier |
| Partially implemented | Projection lag is exported and traced. The provisioned Grafana dashboard has no projection-lag panel |
| Not implemented | Live third-party carrier adapters, carrier pickup booking, carrier label voiding, a returned-shipment workflow, React Router, and GraphQL subscriptions |
| Proposed | Close public self-registration if Admin-only onboarding is required, add production carrier adapters, and extend operational monitoring. Dashed purple boxes in the master diagram identify proposed work |

## 4. Single master end-to-end architecture and flowchart

Read from the login screen down through the two dashboards, then into their shared order and shipment workflow. Follow the dotted branches for queues, projection, real-time notifications, and telemetry. Use your Markdown preview’s diagram zoom or open the diagram at full size to follow cross-service connections. REST paths shown with `/orders`, `/sellers`, and `/carriers` are relative to `/api/v1` in the diagram where the prefix is omitted.

```mermaid
%%{init: {"flowchart": {"htmlLabels": false, "nodeSpacing": 20, "rankSpacing": 28, "curve": "linear"}}}%%
flowchart TD
    subgraph LOGIN["01 · User Login"]
        Start(["ShipHub login screen"]) --> Credentials["Admin or Seller enters email and password"]
        Credentials --> Encrypt["SellerLogin → AuthProvider → loginSeller<br/>RSA-OAEP with the public key from the page"]
    end

    subgraph AUTH["02 · Authentication and Authorization"]
        Login["createAuthController.login → decrypt → authService.login"]
        Verified{"Envelope, credentials and active account valid?"}
        Setup{"Seller password change required?"}
        Temp["Issue password-change-only JWT<br/>SetSellerPassword"]
        Change["POST /api/v1/auth/password/change<br/>Decrypt and validate both entries"]
        Changed{"Matching strong replacement saved?"}
        RetrySetup["Show validation or storage error<br/>Expired setup session returns to login"]
        Session["Issue access JWT and user<br/>AuthProvider stores session and restores via GET /api/v1/auth/me"]
        Role{"Is the authenticated user an Admin?"}
        Denied(["401 invalid or expired session<br/>Show sign-in error or return to login"])
        Login --> Verified
        Verified -->|Yes| Setup
        Verified -->|No| Denied
        Setup -->|Yes| Temp --> Change --> Changed
        Changed -->|Yes| Start
        Changed -->|No| RetrySetup
        RetrySetup -->|"Valid setup token"| Temp
        RetrySetup -->|"Expired setup token"| Start
        Setup -->|No| Session --> Role
        Denied --> Start
    end
    Encrypt -->|"POST /api/v1/auth/login"| Login

    subgraph ADMIN["03 · Admin Dashboard"]
        Admin["SellerDashboard in Admin role<br/>Orders · Sellers · Carriers"]
        AdminOrders["GraphQL orders and order<br/>Create, edit, reassign, cancel or delete eligible orders"]
        Admin --> AdminOrders
    end
    subgraph SELLER["04 · Seller Dashboard"]
        Seller["SellerDashboard in Seller role<br/>Own Orders · Your carriers"]
        SellerList["GET /dashboard/orders<br/>Read-model list with page, shipment status and tracking"]
        SellerOrders["Create or edit own eligible orders<br/>GraphQL order for detail and REST fulfillment"]
        Seller --> SellerList
        Seller --> SellerOrders
    end
    Role -->|Yes| Admin
    Role -->|No| Seller

    subgraph API["09 · REST and GraphQL API Layer"]
        Client["Typed API clients<br/>request / read or graphqlRequest / graphqlQuery"]
        Gateway["Express routes and controllers<br/>POST /graphql → createGraphqlHandler → resolvers"]
        Authorized{"Bearer or authorized Admin API key valid for operation and scope?"}
        APIError(["Reject with 401, 403 or scoped 404<br/>GraphQL returns errors with extensions.code"])
        Client --> Gateway --> Authorized
        Authorized -->|No| APIError
    end
    AdminOrders --> Client
    SellerOrders --> Client
    SellerList --> Client

    subgraph SELLERS["05 · Seller Management"]
        SellerForm["AdminSellersPanel<br/>POST /sellers · PATCH /sellers/:id<br/>GraphQL sellers for the list"]
        SellerValid{"Profile, email, password and carrier selection valid?"}
        SellerWrite["Commit profile and carrier assignments in Order PostgreSQL<br/>Hash temporary password and create MongoDB user"]
        SellerSaved{"Both required writes succeeded?"}
        SellerOK["Return seller and refresh list<br/>New seller starts with password setup"]
        SellerValid -->|Yes| SellerWrite --> SellerSaved
        SellerSaved -->|Yes| SellerOK
    end
    Admin --> SellerForm --> Client
    SellerOK -->|"Seller signs in"| Start

    subgraph CARRIERS["06 · Carrier Management"]
        CarrierForm["ReferenceManager<br/>GET or POST /carriers · PATCH or DELETE /carriers/:id"]
        CarrierValid{"Unique code and valid carrier metadata?"}
        CarrierWrite["Store or deactivate reference<br/>Refresh carrier list and invalidate rate cache"]
        CarrierValid -->|Yes| CarrierWrite
    end
    Admin --> CarrierForm --> Client

    subgraph PERMISSIONS["07 · Seller Carrier Permissions"]
        Permissions["seller_carriers with carriers.is_active<br/>Seller sees GET /carriers/permitted"]
        Eligible{"Active assigned carrier has a rate integration?"}
        PermissionError(["Show 409 for missing assignments or integrations"])
        Permissions --> Eligible
        Eligible -->|No| PermissionError
    end
    Seller --> Permissions
    SellerWrite --> Permissions
    CarrierWrite --> Permissions

    subgraph BUSINESS["10 · Backend Business Logic"]
        Debate["orderService / referenceService / authService<br/>Domain validation and repository calls"]
        QuoteService["rateService checks current seller permissions<br/>Compare, recheck and select"]
        ShipmentService["shipmentService validates ownership and transitions<br/>Reserves labels and applies shipment events"]
        DashboardRead["listDashboardOrders<br/>Auth scope → view query only for order data"]
    end
    Authorized -->|"Yes · order commands"| Debate
    Authorized -->|"Yes · seller administration"| SellerValid
    Authorized -->|"Yes · carrier administration"| CarrierValid
    Authorized -->|"Yes · seller dashboard read"| DashboardRead
    Authorized -->|"Yes · fulfillment"| ShipmentService

    subgraph LIFECYCLE["08 · Complete Order Lifecycle"]
        Create["GraphQL createOrder or POST /orders<br/>Admin selects active seller or Seller uses own account"]
        ValidOrder{"Order or action eligible?<br/>Inputs, ownership, status and idempotency"}
        Pending["Save Pending order<br/>Eligible edits use updateOrder or PUT /orders/:id"]
        Cancel{"Admin cancellation eligible?<br/>Pending and no label or label request in progress"}
        Cancelled(["Order Cancelled · audit saved · block fulfillment"])
        Select{"POST /orders/:id/rate<br/>Quote still permitted and current?"}
        SaveRate["Save selected rate against unchanged order data"]
        Label["POST /orders/:id/shipments/labels<br/>Recheck integration, reserve order, call carrier"]
        LabelSaved{"Carrier label saved in MongoDB?"}
        LabelReady["Shipment LabelCreated · edits locked<br/>Print available label or open stored document"]
        Manifest["POST /orders/:id/shipments/manifest<br/>Generate or replay before pickup"]
        ManifestOK{"Manifest available?"}
        Pickup["Manual PATCH /orders/:id/shipment/status<br/>Mark PickedUp after manifest"]
        Create --> ValidOrder
        ValidOrder -->|Yes| Pending
        Pending -->|"Admin requests cancellation"| Cancel
        Cancel -->|Yes| Cancelled
        Select -->|Yes| SaveRate --> Label --> LabelSaved
        LabelSaved -->|Yes| LabelReady --> Manifest --> ManifestOK
        ManifestOK -->|Yes| Pickup
    end
    Debate --> Create
    Pending -->|"POST /orders/:id/rates"| Permissions
    CarrierValid -->|No| Fix
    SellerValid -->|No| Fix
    SellerSaved -->|No| Rollback

    subgraph PG["11 · PostgreSQL"]
        Refs[("Order PostgreSQL<br/>sellers · carriers · seller_carriers")]
        TrackingDB[("Tracking PostgreSQL<br/>tracking_events · shipment_documents")]
    end
    Login -->|"Check seller link when applicable"| Refs
    SellerWrite -->|"Profile and assignments"| Refs
    CarrierWrite -->|"Reference updates"| Refs
    Permissions -->|"Read current assignments"| Refs
    Create -->|"Check linked seller"| Refs

    subgraph MONGO["12 · MongoDB"]
        Users[("users · credentials and account state")]
        Source[("orders · shipments<br/>Write state and pending projection metadata")]
        Projection["startDashboardProjection → applyDashboardEvent<br/>Versioned upserts, backfill and ownership protection"]
        View[("order_status_view<br/>Indexed seller-scoped read model")]
        Source -.->|"Pending snapshot · OrderCreated or ShipmentStatusChanged"| Projection
        Projection -->|"Apply newer revisions"| View
    end
    Login -->|"Read user and password hash"| Users
    Change -->|"Replace password hash and rotate password version"| Users
    SellerWrite -->|"Create seller login"| Users
    Pending -->|"Write order"| Source
    Cancelled -->|"Persist audit and terminal state"| Source
    ShipmentService -->|"Read and write shipments"| Source
    LabelReady -->|"Persisted label and shipment"| Source
    SaveRate -->|"Persist quote"| Source
    DashboardRead -->|"Read seller rows and count"| View
    View -->|"Return paginated rows"| SellerList

    subgraph REDIS["13 · Redis"]
        Cache[("Seller and carrier-scoped quote cache<br/>TTL 60 seconds")]
        Hit{"Complete quote cached and permissions still current?"}
        Quotes["Return available quotes and unavailable carriers"]
        Cache --> Hit
        Hit -->|Yes| Quotes
    end
    Eligible -->|Yes| QuoteService --> Cache
    CarrierWrite -.->|"Best-effort invalidation"| Cache
    SellerWrite -.->|"Best-effort invalidation"| Cache
    Quotes --> Select

    subgraph CARRIER["16 · External Carrier API Boundary"]
        CarrierAPI["Carrier Mock<br/>POST /rates · POST /labels · POST /events"]
        RateOK{"Any quotes returned?"}
        Signed["deliverWebhook signs the original event body"]
        CarrierAPI -->|"Rate response"| RateOK
        CarrierAPI -->|"Simulated tracking event"| Signed
    end
    Hit -->|"No · miss or Redis unavailable"| CarrierAPI
    RateOK -->|Yes| Quotes
    RateOK -->|"Yes · complete result"| Cache
    RateOK -->|No| RecoverRate
    Label -->|"POST /labels with API key"| CarrierAPI
    CarrierAPI -->|"Carrier label result"| LabelSaved

    subgraph QUEUE["14 · AWS SQS and Background Workers"]
        Ingress["POST /api/v1/webhooks/carriers/:carrierCode"]
        SignedOK{"Signature valid and event acceptable?"}
        Main["TrackingEventsQueue<br/>Tracking, label and manifest messages"]
        Worker["Tracking Service long-polls SQS<br/>validateTrackingMessage → createTrackingProcessor.process"]
        WorkerOK{"Processed or already completed?"}
        Ack["Mark processed when needed<br/>Delete SQS message"]
        Callback["POST /internal/events/carrier<br/>Shared secret → processCarrierEvent"]
        Ingress --> SignedOK
        SignedOK -.->|"Yes · SQS configured, acknowledge 202 after send"| Main
        SignedOK -->|"Yes · queue disabled, synchronous 200 on success"| ShipmentService
        Main -.->|"ReceiveMessage"| Worker
        Worker -->|"Check tracking_events by event ID"| TrackingDB
        Worker -->|"Tracking event"| Callback --> ShipmentService
        WorkerOK -->|Yes| Ack
    end
    Signed --> Ingress
    SignedOK -->|No| Fix
    LabelReady -.->|"Enqueue shipment.label-created"| Main
    ManifestOK -.->|"Yes · enqueue shipment.manifest-created"| Main
    Callback -->|"Callback succeeded"| WorkerOK

    subgraph S3["15 · AWS S3"]
        Bucket[("Private TrackingDocumentsBucket<br/>Label and manifest JSON")]
        DocAPI["GET /orders/:id/shipment/documents/:type<br/>Ownership → Tracking Service → presigned URL or preview"]
    end
    Worker -->|"Document event → PutObject"| Bucket
    Bucket -->|"Successful upload → save document index"| TrackingDB
    TrackingDB -->|"Document indexed"| WorkerOK
    LabelReady -->|"Open stored document"| DocAPI
    DocAPI -->|"Lookup and sign / read"| TrackingDB
    DocAPI -->|"Private JSON or time-limited URL"| Bucket
    DocAPI -->|"Preview manifest from record"| Source

    subgraph LIVE["17 · Socket.IO and Real-Time Updates"]
        Socket["emitShipmentStatus<br/>seller:{sellerId} and admins rooms"]
        Refresh["Re-fetch detail and list as applicable<br/>Seller dashboard polls while visible"]
    end
    Callback -.->|"Applied shipment status"| Socket
    Socket -.->|"shipment:status"| Refresh
    Refresh -.-> SellerList
    Refresh -.-> AdminOrders

    subgraph DELIVERY["20 · Final Shipment Delivery"]
        Moving["PickedUp → InTransit → OutForDelivery<br/>Allowed direct InTransit → Delivered"]
        Exception["Shipment Exception<br/>Resume InTransit or carrier cancellation when allowed"]
        Delivered(["Shipment Delivered · order Delivered"])
        Moving -->|"Valid delivery update"| Delivered
        Moving -->|"Carrier exception"| Exception
        Exception -->|"Valid resume event"| Moving
        Exception -->|"Valid carrier cancellation"| Cancelled
    end
    Pickup --> Moving
    ShipmentService -->|"Accepted carrier or manual transition"| Moving
    Moving -->|"Persist each state"| Source
    Delivered -->|"Persist final state"| Source

    subgraph OPS["18 · CloudWatch, Distributed Tracing, and Grafana"]
        Observation["JSON logs and correlation IDs<br/>OpenTelemetry → Jaeger<br/>Prometheus scrapes /metrics → Grafana"]
        Watch["CloudWatch queue-depth and DLQ alarms"]
    end
    Gateway -.-> Observation
    Projection -.->|"projection lag and apply span"| Observation
    Worker -.-> Observation
    Main -.-> Watch

    subgraph FAILURE["19 · Failure Handling and Recovery"]
        Fix(["Show validation, authorization or status error<br/>Correct inputs, retry eligible action, or stop"])
        Rollback["Seller create failure → attempt PostgreSQL cleanup<br/>Log rollback failure for operator repair"]
        RecoverRate(["Report no rates or 503<br/>Retry eligible carrier failures, per-carrier circuit breaker"])
        RecoverLabel(["Carrier failure releases reservation before label receipt<br/>Recover persisted label or retry unresolved reservation"])
        Retry["Leave failed SQS message unacknowledged<br/>Retry after visibility timeout"]
        DLQ[("TrackingDeadLetterQueue<br/>Redrive after configured receive limit")]
        Operator(["Inspect logs and ledger, correct cause, and redrive manually"])
        Retry -.->|"Receives remaining"| Main
        Retry -.->|"Receive limit reached"| DLQ
        DLQ -.-> Operator
        Operator -.->|"After remediation"| Main
    end
    ValidOrder -->|No| Fix
    Cancel -->|No| Fix
    Select -->|"No · stale, invalid, or unauthorized"| RecoverRate
    LabelSaved -->|No| RecoverLabel
    ManifestOK -->|No| Fix
    DocAPI -->|"Missing index or storage error"| Fix
    SignedOK -->|"Yes · enqueue attempt fails"| RetryProducer(["Return 503 · retry producer request"])
    LabelReady -->|"Document enqueue fails after commit"| RetryProducer
    ManifestOK -->|"Yes · document enqueue fails after commit"| RetryProducer
    Worker -->|"Invalid envelope, ledger or storage failure"| Retry
    WorkerOK -->|No| Retry
    Callback -->|"Rejected or unavailable"| Retry
    DLQ -.-> Watch

    subgraph CONFIGURATION["20 · Rate Configuration"]
        RateEdit["Carriers → Rate integration pencil<br/>RateConfigurationDialog"]
        RateGuard{"Admin JWT and valid carrier, service, currency and prices?"}
        RateWrite["Save rate and revision in MongoDB"]
        RateError["Show invalid, duplicate, stale revision or storage error"]
        RateRules[("carrier_rate_cards")]
        PriceRates["Calculate service rates for assigned carriers"]
        RateEdit --> RateGuard
        RateGuard -->|Yes| RateWrite --> RateRules
        RateGuard -->|No| RateError
        RateWrite -->|"Duplicate or stale write, or storage failure"| RateError
        RateRules --> PriceRates
    end
    Admin --> RateEdit
    PriceRates --> Quotes

    subgraph FILTERS["21 · Dashboard Filtering"]
        FilterForm["Debounced order search and order status dropdown<br/>Changing the status resets pagination"]
        FilterGuard{"Valid filters and role scope?"}
        Ranked["OpenSearch ranks customer and product matches"]
        CurrentRows["MongoDB checks current order and shipment data<br/>Scope, sort and paginate"]
        ReferenceRows["PostgreSQL filters and pages sellers and carriers<br/>MongoDB supplies seller account status"]
        FilterResult["Render results, empty state or request error<br/>Ignore superseded responses"]
        FilterForm --> FilterGuard
        FilterGuard -->|"Text search"| Ranked --> CurrentRows
        FilterGuard -->|"Order filters"| CurrentRows
        Admin -->|"Paginated seller and carrier lists"| ReferenceRows
        FilterGuard -->|No| FilterResult
        CurrentRows --> FilterResult
        ReferenceRows --> FilterResult
        Ranked -->|"Search unavailable"| FilterResult
    end
    Admin --> FilterForm
    Seller --> FilterForm
    FilterForm --> Client
    CurrentRows --> Source
    ReferenceRows --> Refs
    ReferenceRows --> Users

    subgraph FUTURE["Proposed extensions"]
        Enforce["Enforce Admin-only seller provisioning"]
        RealCarrier["Production carrier adapter<br/>Pickup booking and carrier void support"]
    end
    Role -.-> Enforce
    CarrierAPI -.-> RealCarrier

    class Start,Credentials,Encrypt,Temp,Session,Admin,AdminOrders,Seller,SellerList,SellerOrders,SellerForm,CarrierForm,Client,Refresh browser
    class Refs,TrackingDB,Users,Source,View,Cache,RateRules data
    class Main,Bucket,DLQ aws
    class Observation,Watch monitor
    class Denied,APIError,Fix,Rollback,RecoverRate,RecoverLabel,Retry,Operator,RetryProducer,RateError danger
    class Enforce,RealCarrier proposed
    classDef browser fill:#dbeafe,stroke:#2563eb,color:#172554
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#2e1065
    classDef aws fill:#fef3c7,stroke:#b45309,color:#451a03
    classDef monitor fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef danger fill:#fee2e2,stroke:#b91c1c,color:#450a0a
    classDef proposed fill:#faf5ff,stroke:#9333ea,color:#3b0764,stroke-dasharray:5 4
    classDef default fill:#dcfce7,stroke:#15803d,color:#052e16
```

| Symbol or style | Meaning |
| --- | --- |
| Rounded terminal, rectangle, diamond, cylinder | Start or outcome, action, decision, or durable store |
| Solid / dotted arrow | Synchronous call or logical step / asynchronous work, notification, or telemetry |
| Blue / green / purple cylinder | Browser / backend or domain work / database or Redis |
| Amber / teal / red | AWS resource / observability / failure and recovery |
| Dashed purple box | Proposed functionality |

## 5. Authentication and authorization explanation

1. `SellerLogin` handles both roles. `useAuth()` reads `AuthContext` through React's `useContext`. `main.tsx` mounts `AuthProvider`, whose memoized value exposes login, logout, role, session state, and password change. `App.tsx` renders the login, password-setup, or authenticated dashboard screen. The dashboard uses the role to show Admin navigation. Order detail navigation uses the URL hash and a `hashchange` listener.
2. `loginSeller` reads the RSA public key from the served HTML and sends `POST /api/v1/auth/login` with `{email,sentAt,encryptedPassword}`. Express serves the key in the login page, and the development Vite plugin forwards it from the API's `HEAD /` response. Client Web Crypto uses RSA-OAEP/SHA-256 with the timestamp and email as a label. `createAuthController.login` calls `loginCredentials.decrypt`, which checks input shape, timestamp freshness, decryption, and an in-memory replay window, then calls `authService.login`.
3. The service normalizes the email, looks up credentials in MongoDB, verifies the password and active role, and checks the linked seller reference in PostgreSQL for seller logins. Password writes use bcrypt with cost 12 over a SHA-256-derived input. The verifier accommodates older hashes. An invalid credential or envelope returns `401`. The auth router shares an in-memory limit of ten requests per IP per 15 minutes across login, registration, and password change. Once exhausted, it returns `429` with `Retry-After`.
4. Successful normal login returns `{user,token}`. `createAccessToken` signs an HS256 JWT valid for one hour. REST and GraphQL clients attach it as a Bearer token, and Socket.IO supplies it in the handshake. The server checks signature, issuer, audience, expiry, account identity and role, and seller linkage and password version where applicable. `AuthProvider` stores the token in `sessionStorage`, restores through `GET /api/v1/auth/me`, and clears the session on expiry, a matching unauthorized response, or logout.
5. An Admin-provisioned seller with `mustChangePassword` receives `{user,passwordChangeToken}`. This 15-minute token has a separate audience and only authorizes setup. `SetSellerPassword` calls `changeSellerPassword`, which sends two separately encrypted fields, `encryptedPassword` and `encryptedConfirmation`, plus the Bearer setup token to `POST /api/v1/auth/password/change`. The API validates the token, matching passwords, a minimum of 15 trimmed characters and a maximum length of 128, predictable-password checks, and that the password differs from the temporary password. A conditional MongoDB update saves the hash, clears the setup flag, and rotates `passwordVersion`. On `204` the browser clears the session and returns to login. Validation errors allow correction, invalid or expired setup sessions require sign-in again, and a database failure keeps the change from being reported as successful.
6. **Implementation gap.** The supported Admin UI uses authenticated `POST /api/v1/sellers`, but the legacy `POST /api/v1/auth/register` route has a rate limiter and no Admin guard. It accepts the registration payload including `password` and reaches `authService.registerSeller`. The legacy API makes seller self-registration possible. Admin-only onboarding is therefore only partially implemented.

Sources. [Browser auth API](../client/src/api/auth.ts), [AuthProvider](../client/src/auth/AuthProvider.tsx), [session storage](../client/src/auth/session.ts), [auth routes](../server/routes/auth.js), [auth controller](../server/controllers/authController.js), [credential envelope](../server/services/loginCredentials.js), [auth service](../server/services/authService.js), [JWT implementation](../server/utils/jwt.js), [user service](../server/services/userService.js).

## 6. Admin and seller management explanation

| Dashboard section | Reads | Writes and refresh |
| --- | --- | --- |
| Admin Orders | `getOrders` and `getOrder` use GraphQL over authoritative MongoDB orders. GraphQL can optionally resolve the linked seller from PostgreSQL | Create, edit and status changes use GraphQL in the browser. Reassignment and eligible deletion use REST. The UI updates the selected order or list locally, and shipment notifications/reconnects trigger refetches |
| Admin Sellers | `getSellers` uses GraphQL and resolves account state from MongoDB alongside PostgreSQL reference data. Absent a linked login, the service can fall back to reference state. REST also supports listing and single-seller retrieval | `AdminSellersPanel` submits creation and edits to REST, replaces or inserts the returned record in local state, and can refresh the list. The active toggle patches `isActive` |
| Admin Carriers | `ReferenceManager` reads carrier records via REST | Create, edit and toggle active state, then update the displayed record. The API also provides soft deletion |
| Seller Orders and Your carriers | `getDashboardOrders` reads only the seller's `order_status_view` rows for order data. Detail and shipment requests read authoritative data. `getPermittedCarriers` lists active, assigned carriers for the signed-in seller | The seller can create and edit eligible owned orders and fulfill them. The visible list polls every three seconds, and Socket.IO notifications and reconnects can trigger refetches. Fulfillment actions update local detail and tracking state |

### Admin seller provisioning and maintenance

- The create form captures name, email, optional address, temporary password, and carrier choices. Browser validation covers required fields, email format, field lengths and password length. The assignment picker offers active carriers with supported rate integrations. The API can store an assignment to any active carrier, and shipping independently checks integration support.
- `createSellerAccount` sends `POST /api/v1/sellers`. `createAdminAuth` authenticates the Admin JWT or configured Admin API key. `createSellersRouter` separates `carrierIds` and delegates login-account provisioning to `authService.registerSeller`. The service validates registration and checks MongoDB for a duplicate email. `referenceService.createSeller` validates reference fields and IDs. `referenceRepository.withAssignments` writes the profile and assignment set in one PostgreSQL transaction. `userService.createSellerUser` creates the linked MongoDB user with a hashed temporary password and setup flag. The API returns the seller reference with `201`.
- A duplicate may be rejected by the preliminary email check or database uniqueness constraints. Invalid selection rolls back the PostgreSQL transaction. If the reference was created and MongoDB user creation fails, registration attempts to delete the PostgreSQL seller and cascading assignment rows. A failed compensation is logged and needs manual reconciliation. The two databases provide no shared transaction.
- `PATCH /sellers/:id` can edit the profile, replace the full `carrierIds` set, clear assignments with `[]`, deactivate or activate the account, or issue a new temporary password. PostgreSQL profile and assignment changes may already be committed if a subsequent MongoDB update fails. An omitted `carrierIds` preserves the set. `DELETE /sellers/:id` deactivates linked logins and can physically delete a reference-only seller. The active browser panel uses the account toggle.
- Validation errors carry a code, message, and optional details. The UI displays them and retains the form. Admin authorization failure, duplicate email, unavailable databases, and profile/account mismatches have different recovery paths. Inspect both stores before manually retrying a partial cross-store edit.

Sources. [Seller panel](../client/src/components/AdminSellersPanel.tsx), [seller routes](../server/routes/sellers.js), [reference service](../server/services/referenceService.js), [reference repository](../server/repositories/referenceRepository.js), [GraphQL resolvers](../server/graphql/resolvers.js).

## 7. Carrier management and permission explanation

`ReferenceManager` sends the submitted carrier name, code, HTTPS tracking URL template, and optional contact data through `createCarrier` or `updateCarrier`. The Admin-gated router dispatches to `createReferenceController`, `referenceService`, then `referenceRepository`. Validation checks lengths, normalization and the `{trackingNumber}` placeholder. PostgreSQL enforces code uniqueness. The normalized `code` and compatible `carrier_code` are stored alongside metadata and active state. On success the UI refreshes its row, and the service attempts Redis invalidation. Uniqueness errors return `409`, malformed metadata returns `400`, and unavailable dependencies can return `503`.

Carrier connection settings are service configuration. `createCarrierClient` uses `CARRIER_API_URL`, `CARRIER_MOCK_API_KEY` and timeout settings from `loadConfig`. The CRUD form accepts no carrier credentials and performs no upstream connection probe. A supported code is an integration capability marker, and errors such as an invalid upstream API key surface during fulfillment. In this checkout the adapter and simulator support `swiftship`, `parcelpost`, `greenfreight`, and `abc_post`. The schema seeds the first three, with additional carrier records administered separately.

PostgreSQL records seller permissions in the many-to-many `seller_carriers` table. Active mappings to active carriers appear in the seller's list. Rate comparison, selection, and label generation also require an implemented integration. Seller identity comes from authentication or, for authorized Admin fulfillment, from the persisted order. React filtering aids navigation. The server independently checks scopes and allowed carrier codes for direct API requests. Deactivating or deleting a carrier through REST sets its active flag false. Assignments and historical shipment data remain, and existing documents can still be read through the owned order. New rate and label operations exclude the inactive carrier. A rate selected earlier must be revalidated before a new label.

Sources. [Carrier UI](../client/src/components/ReferenceManager.tsx), [carrier routes](../server/routes/carriers.js), [carrier client](../server/services/carrierClient.js), [carrier codes](../server/constants/carrierCodes.js), [mock profiles](../carrier-mock/rates.js), [constraints and initial data](../server/db/postgres-schema.sql).

## 8. Complete order lifecycle explanation

| Stage | User action and internal behavior | Saved state or recovery |
| --- | --- | --- |
| Create and assign | Admin selects an active seller, or Seller submits their own order. `validateOrderInput` checks customer, origin, destination, dates, package count and weight. GraphQL carries `idempotencyKey`, and REST uses `Idempotency-Key`. The service hashes the normalized request and links the order to the persisted seller | MongoDB creates `Pending` and records `OrderCreated` projection work. An exact-key replay returns the existing order. A reused key with different content returns `409`. Invalid data, missing seller, or unavailable storage returns an error |
| View, edit, reassign or delete | Order detail uses scoped queries. Pending unlabelled orders allow details edits. Changing rate inputs clears the selected rate. Admin reassigns or deletes eligible Pending orders without a selected rate | Reassignment temporarily hides the old dashboard row until the newer revision projects. Deletion marks projection work and hides the row before source cleanup. Stale or unauthorized actions fail |
| Compare rates | Submit positive dimensions to `POST /orders/:id/rates`. `rateService.getRates` checks Pending status, active seller carrier permissions and supported integrations, then queries Redis or requests each eligible Carrier Mock quote in parallel | A full result is cached for 60 seconds. Redis failure falls through to carrier calls. Partial success includes `unavailableCarriers`. Zero quotes can return an empty list, and total upstream failure returns `503`. Missing permissions or configured integrations yields `409` |
| Select rate | `POST /orders/:id/rate` checks `rateId` and dimensions, re-shops current authorized rates, and saves only against unchanged shipment inputs and eligible state | Stores `selectedRate` on the Pending order. A stale or unavailable rate is rejected. The app revalidates quotes; it does not model an independent carrier quote expiration timestamp |
| Generate label | `shipmentService.createLabel` reserves the order, checks permission again and calls Carrier Mock. It persists the carrier response with the edit lock, creates or reuses the shipment, then publishes a label event if SQS is configured | Shipment `LabelCreated`. The order may still be `Pending`. A pre-carrier-response failure releases the reservation; a carrier success followed by a storage error can leave a reservation for retry. A publish failure after a successful write returns `503` with the saved label intact. Retries reuse persisted data and a deterministic event ID |
| View or print document | Browser prints from available shipment data or opens a preview. Manifest preview is constructed from the saved shipment. Stored label preview goes through the Tracking Service and reads the private object via a presigned URL | Document storage is asynchronous. A missing index/object returns a document error, and a successful label in MongoDB remains eligible for printing through the local label view. The document endpoint also returns a presigned download URL when called without `format=preview` |
| Manifest | `createManifest` operates on a saved `LabelCreated` shipment, generates a manifest reference locally, records a lifecycle event, and queues a document when configured. Repeated requests reuse the reference | Shipment `Manifested`. An incompatible status or missing label is rejected. No carrier manifest call is made. Queue or object-storage failure can delay stored export without preventing a preview from existing shipment data |
| Pickup and delivery | Manual pickup requires a manifest. Carrier events can advance from `LabelCreated` on allowed paths. The service enforces the transition table for `PickedUp`, `InTransit`, `OutForDelivery` and `Delivered` | The order projects to `In Transit` and finally `Delivered`. Direct `InTransit → Delivered` is allowed. Where permitted, carrier events move to `Exception`, then resume `InTransit` or cancel. Manual marking simulates milestones and does not book a pickup; booking and provider rejection at booking have no implemented path |
| Cancel | Admin uses the status change mutation or REST status patch. `cancelOrder` requires Pending with no label and no active reservation | On success, stores `Cancelled` and the Admin/time/previous-status audit in the same MongoDB update, then blocks further fulfillment. A labelled order is rejected because Carrier Mock has no void operation. A separate, valid carrier cancellation event can still update a shipment under the transition table |

Widths, lengths, weights and fixture availability influence mock quotes. Its address validation checks shipment inputs rather than using carrier address-verification or geocoding. Delivery delays and failed attempts can be represented by explicit `Exception` events and messages where transitions allow, and the system has no dedicated returned-shipment state.

Sources. [Order service](../server/services/orderService.js), [rate service](../server/services/rateService.js), [shipment service](../server/services/shipmentService.js), [shipment transitions](../server/constants/constant.js), [FulfilmentPanel](../client/src/components/FulfilmentPanel.tsx), [document renderer](../client/src/utils/shippingLabel.ts).

## 9. Frontend-to-backend API mapping table

Browser calls follow **component → typed API client → Express authentication or GraphQL resolver authorization → controller/resolver → service → repository or upstream → response → React update**. Browsers send JSON for REST and send `{query,variables}` for GraphQL. The REST base below is explicit. GraphQL operation names in the table are lower-case schema fields. For example the browser's named query `Orders` selects the schema field `orders`. Internal calls follow separate authentication at the service boundary.

| UI, action and frontend function | Transport and operation | Backend, validation and dependency | Result and UI behavior |
| --- | --- | --- | --- |
| `SellerLogin` submits via `useAuth().login` → `loginSeller` | REST `POST /api/v1/auth/login` | `createAuthRouter` → rate limiter → `createAuthController.login` → `loginCredentials.decrypt` → `authService.login` → MongoDB and seller link | `{user,token}` or `{user,passwordChangeToken}`, with errors displayed by the login form |
| `AuthProvider` restores session via `getCurrentUser` | REST `GET /api/v1/auth/me` | `createSellerAuth` → `authService.authenticate` and `currentUser` | User profile or unauthorized, then restore dashboard or clear session |
| `SetSellerPassword` → `changeSellerPassword` | REST `POST /api/v1/auth/password/change` | Rate limit → `createAuthController.changePassword` → setup-token and password checks → conditional MongoDB update | `204`, clear session, show success and sign in again |
| `SellerDashboard` (Admin) → `getOrders` | GraphQL `POST /graphql`, `orders(page,pageSize,customerName)` | `requireUser` → `orderService.listOrders` → `orderRepository.listPage` | Paginated rows, local search/loading/error states |
| `SellerDashboard` (Seller) → `getDashboardOrders` | REST `GET /api/v1/dashboard/orders`, alias `GET /dashboard/orders` | `createSellerAuth` and seller-role gate → `listDashboardOrders` → `OrderStatusView` | Paginated scoped projected rows, updated on polls and refresh |
| Order detail → `getOrder` | GraphQL `order(id)` via `POST /graphql` | `requireUser` → `orderService.getOrder` → seller-scoped MongoDB order, with legacy shipment check for existing labels | Order or scoped error, refresh detail and edit lock |
| Create order → `createOrder` | GraphQL `createOrder(input,sellerId,idempotencyKey)` via `POST /graphql`; REST equivalent `POST /api/v1/orders` | Resolver or `createOrderController.create` validates active assignment → `orderService.createOrder` → `orderRepository.create` | Order payload, REST `201` or `200` on replay. Insert into UI and show confirmation or error |
| `AdminOrderEditForm` or eligible seller detail → `updateOrder` | GraphQL `updateOrder(id,input)`; REST equivalent `PUT /api/v1/orders/:id` | Resolver or controller `update` → `orderService.updateOrder` → `updateDetails` with ownership, Pending and label guards | Returned order replaces detail and eligible list state, or show conflict |
| Admin order tools → `assignOrder`, `deleteOrder`, `updateOrderStatus` | REST `PATCH /api/v1/orders/:id/seller`, `DELETE /api/v1/orders/:id`; GraphQL `updateOrderStatus(id,status)`, REST equivalent `PATCH /api/v1/orders/:id/status` | Controller `assign` or `remove`, or resolver/controller status gate → `assignOrder`, `deleteOrder`, `cancelOrder` or `updateOrderStatus` → MongoDB conditional writes | Update row and details or remove after `204`. Admin-only reassignment, deletion, and cancellation; non-cancellation status API remains available under normal order scope and transition rules |
| `AdminSellersPanel` → `getSellers` | GraphQL `sellers`; API also offers GraphQL `seller(id)` and REST `GET /api/v1/sellers` and `GET /api/v1/sellers/:id` | Admin authorization → resolvers or `createSellersRouter` → `referenceService` plus MongoDB account lookup | Seller reference and account status, picker and list update |
| Seller management → `createSellerAccount`, `updateSeller` | REST `POST /api/v1/sellers`, `PATCH /api/v1/sellers/:id`; API also exposes `DELETE /api/v1/sellers/:id` | Admin router → `authService.registerSeller`, `referenceService`, `userService` as applicable → PostgreSQL/MongoDB | Updated reference or validation/duplicate error, local list refresh. `deleteSeller` client helper exists and deletion is not the primary Admin panel action |
| Admin Carriers → `getCarriers`, `createCarrier`, `updateCarrier` | REST `GET /api/v1/carriers`, `POST /api/v1/carriers`, `PATCH /api/v1/carriers/:id`; also exposes `GET` and `DELETE /api/v1/carriers/:id` | `createAdminAuth` → `createReferenceController` → `referenceService` → PostgreSQL; write invalidates Redis best effort | Saved carrier or `204` on delete, updates table or displays API error |
| Seller Carriers → `getPermittedCarriers` | REST `GET /api/v1/carriers/permitted` | Seller authorization → `referenceService.listPermittedCarriers` → `referenceRepository.listPermittedCarriers` | `{data}` with active assignments and support flags. The request cannot choose another seller |
| `FulfilmentPanel` → `getCarrierRates`, `selectCarrierRate` | REST `POST /api/v1/orders/:id/rates`, `POST /api/v1/orders/:id/rate` | `createShippingController.getRates` / `selectRate` → `rateService` → MongoDB, PostgreSQL, Redis and Carrier Mock | `{data,unavailableCarriers}` or updated order. Show partial results, stale selection or permission errors |
| `FulfilmentPanel` → `createShippingLabel`, `createShipmentManifest` | REST `POST /api/v1/orders/:id/shipments/labels`, `POST /api/v1/orders/:id/shipments/manifest` | Shipping controller → `shipmentService.createLabel` / `createManifest` → scoped MongoDB writes, Carrier Mock for label, optional SQS for document | `201` for new shipment/document state, `200` for replay, or error. UI updates shipment and label lock or enables retry |
| `FulfilmentPanel` → `getShipment`, `markShipmentStatus` | REST `GET /api/v1/orders/:id/shipment`, `PATCH /api/v1/orders/:id/shipment/status` | Shipping controller → `shipmentService.getShipment` / `markStatus` → `shipmentRepository`, order status update and projection | Shipment or null, or `{shipment,order,duplicate}` on status action. Refresh detail and milestone display |
| `FulfilmentPanel` → `getShipmentDocument` | REST `GET /api/v1/orders/:id/shipment/documents/:type?format=preview`; without query returns URL | `getDocumentUrl` checks order scope and type → manifest preview from MongoDB, or `trackingClient` → Tracking Service internal route → PostgreSQL and S3 | Render preview or show storage/availability error. URL form returns `{url,expiresIn}` |
| Admin user management, API clients | REST `GET/POST /api/v1/users`, `GET/PATCH/DELETE /api/v1/users/:id`. GraphQL `users`, `user`, `createUser`, `updateUser`, `deleteUser` | Admin authorization → `createUserController` or resolver → `userService` → MongoDB | User/page, delete result, or Admin/validation error. The three dashboard tabs do not include a users panel |
| Carrier simulator → Order Service → worker | `POST /api/v1/webhooks/carriers/:carrierCode`; private `POST /internal/events/carrier` | HMAC, rate limit, queue intake, SQS, tracking ledger, internal shared secret → `processCarrierEvent` | `202` after a queue acknowledgement, `200` for local synchronous processing, or error. Accepted callback can emit a scoped socket event |
| Internal document access | `GET /internal/documents/:orderId/:type` from `trackingClient` | `createTrackingHttpApp` verifies internal header → `findDocument` → `signedUrl` | Private presigned URL, `404` if unindexed, or `503` on dependency failure |

The GraphQL schema defines `orders`, `order`, `sellers`, `seller`, `users`, and `user` queries and the six mutations shown above. There is no `Subscription` root. `createGraphqlHandler` validates the document with standard rules and a maximum depth of five, builds request-scoped loaders, and executes resolvers against the same services used by REST. GraphQL operation failures are generally returned in an HTTP `200` response with `errors`; a missing query string returns `400`. The client checks the response body for errors. REST returns HTTP status plus `{error:{code,message,details?}}` on handled application failures.

Sources. [Browser API modules](../client/src/api), [public API composition](../server/app.js), [GraphQL schema](../server/graphql/schema.graphql), [GraphQL handler and depth rule](../server/graphql/index.js), [request-scoped loaders](../server/graphql/loaders.js), [REST routes](../server/routes).

## 10. Technology usage — what, why, where, and how

| Technology or pattern | What and why | Implementation, data and failure behavior |
| --- | --- | --- |
| React and TypeScript | Render role-based views and type API payloads | `App.tsx`, `components/`, `types/order.ts`. Component state tracks forms, pagination, loading and errors. Build runs TypeScript before Vite |
| Browser navigation and code splitting | Use a lightweight hash-based detail route and defer heavy views | `SellerDashboard` reads `#/orders/:id`; `App` gates session-dependent content. `React.lazy` and `Suspense` cover the dashboard, password setup, Admin panels and fulfillment. No React Router dependency or router tree is present |
| Context and render optimization | Keep one browser auth/session owner and limit repeated renders and requests | `AuthContext`, `AuthProvider`, `useAuth`; memoized context values and callbacks. `OrderTable`, `FulfilmentPanel` and seller panel use memoized rendering where applicable. `useMemo` derives active sellers and tracking display. `SellerDashboard` debounces search and coalesces socket updates. REST and GraphQL clients deduplicate in-flight reads |
| REST and GraphQL | REST maps naturally to resource and command endpoints; GraphQL selects order, seller and related fields from one schema | Express mounts REST routers and `POST /graphql`. Controllers and resolvers handle transport and authorization. Services validate domain rules, repositories perform storage. REST and GraphQL share business services and return errors in their respective formats |
| JWT, bcrypt and RBAC | Authenticate signed sessions and enforce access per operation | `jwt.js`, `authService.js`, `userService.js`, Admin/seller middleware, resolver guards and scoped database filters. Unauthorized and forbidden operations receive consistent errors |
| Socket.IO | Notify sellers and Admins promptly after the tracking callback applies an event | `attachSocketServer` authenticates the handshake; `emitShipmentStatus` emits to `seller:{sellerId}` and `admins`. `SellerDashboard` handles connection state, refetches on reconnect, and coalesces shipment notifications. The seller list also polls, and shipment detail uses tracking polling when appropriate |
| Redis and resilience | Avoid repeating equivalent quote requests and isolate cache entries by authorization scope | `rateCacheKey` hashes seller ID, sorted permitted integration codes and normalized shipment dimensions, weight, package count and route into `shiphub:rates:v2:<hash>`. Writes cache only complete results for 60 seconds. Permission reads go to PostgreSQL. Assignments and carrier changes invalidate rate keys best effort. Cache errors fall through. Per-carrier retry and circuit breaker logic stays in `rateService` and `circuitBreaker` |
| Carrier API and HMAC webhooks | Separate carrier interaction from order commands and verify incoming events | `carrierClient` calls the simulator over HTTP with `X-Api-Key`, validates payloads and bounds requests. `carrierWebhookAuth` checks the HMAC signature on the raw body. Carrier Mock's `deliverWebhook` retries transport/5xx and stops on 4xx. Webhook intake has a separate in-memory limit of 120 requests per minute per IP |
| SQS, worker and idempotency | Buffer asynchronous tracking and document work, absorb retries, and isolate document dependencies | `createTrackingQueue` sends versioned envelopes. Tracking Service receives batches, records event outcomes and deletes successfully processed/completed duplicates. Errors remain for redelivery and can move to DLQ. Stable document keys and MongoDB event IDs make side effects replay-aware |
| S3 | Store shipment documents separately from transactional records | `createDocumentStore` writes label/manifest JSON and signs GET URLs. The tracking index holds object references. The public Order Service authorizes access before requesting a signed URL |
| CQRS and durable projection | Provide a compact indexed seller dashboard with measurable eventual consistency | `withDashboardEvent` stamps source writes with a pending flag and revision. `startDashboardProjection` and `applyDashboardEvent` update `order_status_view`, independently versioning order and shipment fields, and retry stored work. There is no event sourcing requirement to replay all past domain events |
| PostgreSQL, MongoDB and migrations | Preserve relational reference constraints and document-oriented shipment state | PostgreSQL bootstraps repeatable SQL and validates fresh/legacy schemas. Tracking Service initializes its own tables. Mongoose initializes collections and indexes. A database outage affects commands and readiness, and existing projections recover from pending writes |
| Docker, Compose and GitHub Actions | Reproduce local dependencies and verify the application | The API Dockerfile bundles the built web client. Compose connects API, Tracking Service, Carrier Mock, MongoDB, PostgreSQL, Redis, Prometheus, Jaeger and Grafana. CI starts isolated MongoDB/PostgreSQL, runs lint, production build, schema validation, application suites and mock-carrier suites. The checked workflow performs verification; AWS provisioning is separate |

## 11. PostgreSQL and MongoDB responsibilities

| Store | Source of truth and structure | Constraints, indexes and access |
| --- | --- | --- |
| Order PostgreSQL via `DATABASE_URL` | `sellers`, `carriers`, `seller_carriers`. Seller identity used for ownership is linked across stores by ID. Current schemas preserve existing generated numeric IDs and support UUID IDs for fresh installs | Separate seller/carrier primary keys, unique seller email and carrier codes, legacy `sellers.carrier_id` FK, and many-to-many assignment PK `(seller_id,carrier_id)` with FKs, active flags, actor and timestamps. Partial active lookup index. PostgreSQL transactions cover seller profile plus assignment-set changes |
| Tracking PostgreSQL via `TRACKING_DATABASE_URL` | `tracking_events` stores ID, event type, version, correlation ID, payload, status, timestamps and last error. `shipment_documents` maps a shipment and document type to order, owner, object key and reference | Event ID PK, processing/completed status check, document PK `(shipment_id,document_type)`, document type check and unique object key. References across databases are application-managed. The source does not declare a separate `(order_id,document_type)` lookup index |
| Order Service MongoDB via `MONGODB_URI` | `users` holds credential hash, role, active state, seller link and password setup/version. `orders` holds order details/status, seller, selected rate, optional saved label and cancellation audit. `shipments` holds one shipment per order, carrier/rate, tracking number, status, manifest data and embedded tracking events | User email uniqueness and seller link index; order number and sparse idempotency-key uniqueness plus seller/date/status indexes; shipment order ID and tracking number uniqueness and sparse event-ID index. The MongoDB database name is configured through the URI |
| MongoDB `order_status_view` | Derived dashboard fields including order status, shipment status, carrier and tracking number. One record is keyed by order ID, including lifecycle metadata used by the projector | Seller and visible-state/date index, independent order and shipment revisions, and a sparse ownership-hold index. Endpoint filters by authenticated seller and hides stale transfer ownership. There are no joins to the source order or shipment collection on dashboard reads |

Seller provisioning links PostgreSQL references to MongoDB users by seller ID. Orders and documents carry the same seller ID for scoping, while the tracking worker sends carrier status through the internal API instead of writing Order Service MongoDB directly. Publishing a queue message and writing MongoDB are separate operations. By contrast, dashboard work is marked in the same document write as the authoritative order or shipment change. The worker scans pending changes, applies newer revisions, and acknowledges only the still-current source revision. On restart it resumes pending work and backfills older records. Temporary ownership holds protect reassignment, and the worker reconciles abandoned holds.

Sources. [Order PostgreSQL schema](../server/db/postgres-schema.sql), [tracking PostgreSQL schema](../tracking-service/db.js), [MongoDB models](../server/models), [projection implementation](../server/services/dashboardProjection.js), [dashboard query](../server/services/dashboardService.js), [schema validation script](../server/scripts/validate-postgres-schema.js).

## 12. Failure handling and recovery mechanisms

| Boundary | Detection and automatic behavior | Recovery and user effect |
| --- | --- | --- |
| Authentication and authorization | Invalid login returns `401`; throttled clients receive `429`; disallowed actions return `403` or a scoped `404`. A matching unauthorized API response clears browser auth state | Correct the request, wait for rate-limit recovery, sign in again, or use an authorized role |
| PostgreSQL and MongoDB startup/runtime | Order Service retries initial connection and schema checks, and readiness reports unavailable dependencies. Controllers and GraphQL resolvers map recognized database failures to service-unavailable errors. PostgreSQL assignment changes roll back transactionally | Inspect readiness and logs; restart or recover the affected database. Unsuccessful seller compensation or a partially committed profile update can require a comparison of both stores |
| Orders and cancellation | Invalid inputs and scope, idempotency conflict, changed snapshot, persisted label, and unsupported state use validation or conflict errors. Admin cancellation writes status and audit only when the conditional update succeeds | Reuse the same idempotency key for the same order submission, refresh state before retrying, and keep labelled orders in fulfillment unless a valid carrier event applies |
| Rate cache or carrier | Cache read/write errors and unavailability fall back to carrier requests. A retryable rate call has one retry with short backoff. Three consecutive breaker failures open the circuit, and after 15 seconds a half-open probe can recover it | Partial responses list unavailable carriers. Zero eligible integrations returns a configuration/permission error. Investigate carrier health, network, and credentials for sustained upstream failures |
| Label, manifest and documents | Label generation reuses an existing shipment or persisted label. A new carrier failure before a label response releases the reservation. Persisted labels can be replayed to send missing document events. An unresolved reservation becomes retryable after two minutes. Queue publish rejection returns `503`. Document failures remain eligible for SQS retries | Refresh the order, retry the same label or manifest action when appropriate, and inspect the queue and document index. A shipment can have a printable label while the stored document is still unavailable |
| Carrier webhook intake | Invalid signature, unacceptable body or unsupported transition is rejected. Carrier Mock retries network/5xx up to five attempts with exponential backoff and stops on 4xx. With SQS enabled, `202` means the event was enqueued | Investigate carrier and intake logs by event ID. For `abc_post`, correct the queued-intake code-format mismatch described in section 15 before relying on those webhook updates |
| Tracking worker and S3 | `beginEvent` skips completed IDs; deterministic object keys and the index make document retries reusable. MongoDB shipment event IDs and occurrence timestamps prevent replay or stale accepted status from replacing newer status. Failed work records an error when possible. After success the worker deletes the message; failure leaves it for redelivery | Inspect the ledger, queue, and structured logs; repair the underlying failure and manually redrive from the DLQ if appropriate. The worker has no separate permanent-error acknowledgement path, so invalid messages can still reach DLQ after retries |
| Socket.IO and projection | Reconnects refetch, and the visible seller dashboard polls. Projection logs a warning and retries pending records. Older and repeated revision snapshots cannot override newer versions | An old list status can coexist briefly with newer detail. Check lag and `dashboard.projection.apply`, then confirm MongoDB readiness and wait for catch-up. An operator can use the existing debug delay controls to reproduce the gap |

### Rate configuration and search

| Screen | API and execution path |
| --- | --- |
| Carrier rate editor | The administrator dialog uses `/api/v1/carriers/:id/rate-card` and its `/configurations` routes to manage carrier service rates and read their revisions. |
| Order status and search | The Orders screen filters by order status and offers customer or product search. Both use `GET /api/v1/search/orders`, which calls `orderService.searchOrders`. The API also accepts order ID or order number, tracking number, shipment status, seller ID, carrier, service, customer, product, created and shipment date ranges, sort, and pagination. The seller ID for seller requests comes from the authenticated session. Text queries retain the existing OpenSearch candidate window of 1,000 before MongoDB validates ownership and applies the filters. A search outage returns `503` for text queries. |
| Seller and carrier directories | `GET /api/v1/sellers?page=…` and `GET /api/v1/carriers?page=…` call the paginated reference service. Existing unpaged reads continue to serve selectors. Seller account status prefers the linked MongoDB login and falls back to the PostgreSQL reference record. |

Redis caches raw quotes from Carrier Mock. For carriers with saved service configurations, the Order Service calculates quotes from the current MongoDB rates. Selection rechecks available rates and persists the selected amount and rate identifier for label generation. Existing selected rates and shipments retain their saved amounts.

Sources. [Carrier rate calculation](../server/services/carrierBaseRateService.js), [order search](../server/services/orderService.js), [reference filters](../server/services/referenceFilters.js).

### SQS envelope and document lifecycle

The CloudFormation logical resources are `TrackingEventsQueue` and `TrackingDeadLetterQueue`. The template does not set fixed physical queue names. The API and worker are configured through `TRACKING_QUEUE_URL` and `TRACKING_DLQ_URL`. Envelopes carry `type`, `version`, `eventId`, `occurredAt`, `correlationId`, `queuedAt`, `payload`, and optional trace context.

| Message type | Producer and payload | Worker action |
| --- | --- | --- |
| `carrier.tracking-received` | Webhook intake, `{carrierCode,event}` and namespaced `carrier:<eventId>` | Consult tracking ledger, forward to private Order Service, apply scoped shipment and order transitions |
| `shipment.label-created` | Label generation or replay, with order, seller and shipment IDs, label reference and label data | Write `orders/<orderId>/shipments/<shipmentId>/label.json` and upsert document index |
| `shipment.manifest-created` | Manifest generation or replay, with shipment references, manifest metadata and content | Write `orders/<orderId>/shipments/<shipmentId>/manifest.json` and upsert document index |

Tracking Service long-polls for up to 20 seconds and receives up to 10 messages per request. The default visibility timeout is 60 seconds, and the CloudFormation redrive policy defaults to five receives. The main and dead-letter queues use encrypted storage and a 14-day retention period. The bucket is private, encrypted, versioned and uses presigned links. The Tracking Service default signed URL lifetime is 300 seconds. S3 upload can succeed before indexing fails, and retry reuses the same key. Readiness probes PostgreSQL and SQS when configured. They do not probe S3 on every check.

Sources. [REST error handler](../server/middleware/errorHandler.js), [webhook delivery](../carrier-mock/webhooks.js), [SQS producer](../server/queue/trackingQueue.js), [tracking worker](../tracking-service/index.js), [worker processing](../tracking-service/processor.js), [S3 access](../tracking-service/s3.js), [CloudFormation](../infra/aws/tracking-events.yml).

## 13. Monitoring, logging, and distributed tracing

- **Health and logs.** The Order and Tracking services expose `/health/live`, `/health/ready`, and `/metrics`. JSON logs include service, timestamp, event ID, correlation ID, outcome and trace fields when available. The API propagates `X-Correlation-ID` and logs request duration. The worker logs receive failures, processing failures and retries. The Order Service logger and Carrier Mock redact configured secret material. Treat log retention and access as deployment concerns.
- **Prometheus and Grafana.** Prometheus scrapes the two service metrics endpoints on its Compose network every 15 seconds. It evaluates rules for a service scrape outage and main queue backlog. The Grafana **ShipHub Overview** dashboard uses Prometheus and shows order creation rate, p95 carrier webhook processing time, HTTP error rate by service and SQS depth. The webhook panel measures tracking processing time, and the repository does not provision a general API latency panel. Use request logs and traces for individual endpoint timing.
- **Projection lag.** Query `shiphub_projection_lag_seconds{job="order-service"}` in Prometheus or Grafana Explore. The metric reports the age of the oldest pending change observed by the Order Service worker and returns to zero after the queue of projection work drains. A short debug delay can fit between two Prometheus scrapes, so scrape `GET /metrics` directly when demonstrating `PROJECTION_DELAY_MS=5000`. The [Day 38 evidence](iteration-9.md#debug-exercise-evidence) includes the delayed response, rising metric and catch-up trace.
- **OpenTelemetry and Jaeger.** `startTracing` configures the Node SDK and OTLP export. HTTP middleware extracts trace headers on public Order API and Tracking HTTP requests. The queue producer injects context; the worker restores it in `tracking.process` and forwards trace headers for its internal callback. The internal Order listener has separate authorization and does not mount the same HTTP tracing middleware. Node auto-instrumentation can supply dependency spans where supported; there is no browser tracing SDK or Carrier Mock trace instrumentation in this checkout. `dashboard.projection.apply` can restore trace headers saved with a write and records event type, revision and lag. Use trace IDs to follow spans, and correlation/event IDs to match logs when a trace is incomplete.
- **CloudWatch.** CloudFormation defines a visible-main-queue alarm at 100 messages for five consecutive one-minute evaluations and a visible-DLQ alarm for any visible message after one one-minute evaluation. That covers infrastructure backlog and persistent retries. Worker exceptions are logged by the application. This template defines no application log shipping, notification actions, or worker-error alarm. The repository's Prometheus rules and CloudWatch alarm states are separate monitoring paths.

Sources. [Tracing instrumentation](../observability/tracing.js), [metrics implementation](../observability/metrics.js), [Prometheus configuration](../observability/prometheus.yml), [alert rules](../observability/prometheus-alerts.yml), [Grafana dashboard](../observability/grafana/dashboards/shiphub-overview.json), [CloudWatch resources](../infra/aws/tracking-events.yml), [observability runbook](iteration-8-observability.md).

## 14. Security and role-based authorization

| Boundary | Checks and scope |
| --- | --- |
| Browser | Auth state gates rendered screens, Admin-only controls follow the session role, and the API is authoritative for every data access. The login envelope protects the credential payload and requires Web Crypto on HTTPS or localhost. Use HTTPS for the deployed application |
| Public REST and GraphQL | JWT verification and current-user lookup, role and ownership checks, active seller checks where applicable, and input validation. Reference/user administration permits the configured Admin API key as well as Admin JWT according to its middleware. Seller order access uses the authenticated seller ID; a direct call cannot choose a different owner |
| Seller edit restrictions | The backend checks Pending and absence of a stored label or active concurrent label operation where relevant. Permission/version checks run in the service and conditional write, so hiding an Edit button is not the enforcement mechanism |
| Socket.IO | A supplied JWT is authenticated on connection. Sellers join only their own seller room, Admins join `admins`, and the producer targets those rooms. The browser clears expired sessions. The server has no separately implemented periodic token revalidation for already-connected sockets |
| Webhook and internal APIs | Webhook HMAC uses the exact raw request body and timing-safe comparison. The separate Order Service internal API and Tracking document API use the internal shared-secret header. The private callback supplies carrier data, and the service verifies the shipment matches the carrier |
| Persistence and document access | Seller assignment and order lookups scope data. The S3 bucket blocks public access and supports time-limited URLs that can be used by whoever holds them until expiry. The Order Service checks ownership before issuing access. IAM policies separate enqueue from consume/storage permissions |
| Secret configuration | Keep signing, AWS, carrier and internal credentials on the server or deployment platform. Configuration resolves secret-file overrides for supported settings. This document uses setting names only |

## 15. Existing implementation gaps

| Finding | Impact and evidence |
| --- | --- |
| Public legacy registration route | A caller can reach `POST /api/v1/auth/register` directly without an Admin JWT. Admin-only seller creation is a UI convention for normal onboarding, not the sole backend path. See [auth router](../server/routes/auth.js) |
| `abc_post` webhook code mismatch | Carrier Mock and rate integration accept `abc_post`. The queued webhook route uses a carrier-code pattern limited to letters, digits and hyphens, so a correctly signed `abc_post` event can receive `400` before enqueue. The synchronous fallback has a different validation path. See [configured codes](../server/constants/carrierCodes.js), [mock profiles](../carrier-mock/rates.js), and [queued intake](../server/routes/webhooks.js) |
| Mock lifecycle and document boundaries | Production quotes, provider pickup booking, voiding, carrier address validation and return-to-sender workflows have no current adapters. Manual milestones and local manifests support the demo. Without a queue, automatic S3 document jobs are skipped. See [carrier mock](../carrier-mock/server.js) and [shipment service](../server/services/shipmentService.js) |
| Cross-store and queue consistency | Seller creation has compensation rather than a distributed transaction. Seller update can commit one store before a second fails. Order and shipment updates or document publication can fail between writes. Completed worker-event deduplication and conditional writes support retries; concurrent processing is not an exactly-once transaction. See [seller router](../server/routes/sellers.js), [shipment service](../server/services/shipmentService.js), and [tracking ledger](../tracking-service/db.js) |
| Real-time delivery and telemetry gaps | Socket.IO notifications come from the internal carrier callback. Manual updates and synchronous fallback do not emit through that callback; clients use detail updates or polling. Grafana lacks provisioned projection lag/general API latency panels, and CloudWatch lacks notification actions. See [internal events](../server/internalEventsApp.js), [seller dashboard](../client/src/components/SellerDashboard.tsx), and [Grafana dashboard](../observability/grafana/dashboards/shiphub-overview.json) |
| Delivery automation | CI runs builds and tests, and CloudFormation defines infrastructure. No automated deployment stage is defined in the checked-in workflow. See [CI workflow](../.github/workflows/ci.yml) |

## 16. Recommended improvements

1. Put the legacy registration route behind Admin authorization or retire it, then test direct REST access as unauthenticated, Seller, and Admin. Review already-created accounts against the intended provisioning policy.
2. Use one carrier-code validation contract across registry, simulator, and queued webhook intake. Cover `abc_post` end to end with an actual queued event and normalize supported codes consistently.
3. Add provider adapters and capability flags for live quotes, label creation, pickups, voids, address validation, and returned shipments. Surface provider capability in the UI and confirm upstream results before advancing statuses.
4. Put document publishing behind a durable outbox and automate reconciliation of PostgreSQL/MongoDB seller records. Consider worker concurrency controls and clarify redrive ownership.
5. Add a projection-lag panel and alert, API duration histograms, an operator-facing failed-event report, and explicit CloudWatch notification actions. Test those alerts with controlled local or sandbox failures.
6. Add ongoing Socket.IO session revalidation and connect manual and queue-disabled status updates to a common authorized notification path. Instrument the internal callback explicitly where trace coverage is needed.

## 17. Rate and filtering change inventory

| Area | Added | Updated |
| --- | --- | --- |
| React screens | `RateConfigurationDialog.tsx`, `ReferencePagination.tsx`, `hooks/useReferencePage.ts` | `App.tsx`, `App.css`, `ReferenceManager.tsx`, `AdminSellersPanel.tsx`, `SellerDashboard.tsx`, `SellerLogin.tsx`, `SetSellerPassword.tsx`, `auth/AuthProvider.tsx` |
| Frontend API | `rateConfigurations.ts` | `auth.ts`, `orders.ts`, `references.ts` |
| API and application | | `app.js`, `index.js`, `realtime.js`, `routes/carriers.js`, `routes/sellers.js` |
| Services | `referenceFilters.js` | `authService.js`, `orderService.js`, `rateService.js`, `referenceService.js`, `userService.js`, `constants/carrierCodes.js`, `utils/validations.js` |
| Data | `repositories/carrierRateCardRepository.js` | `db/postgres-schema.sql`, `models/Order.js`, `models/Shipment.js`, `models/users.js`, `repositories/orderRepository.js`, `repositories/referenceRepository.js`, `repositories/userRepository.js` |
| Verification and configuration | | `server/scripts/validate-postgres-schema.js`, `server/test/integration/database.integration.test.js`, `.env.example`, `docker-compose.yml`, `docs/endtoend.md` |

## Carrier base rate configuration

In **Carriers**, open a carrier’s rate configuration dialog. Administrators can manage service base rates in this dialog. Sellers get only calculated quotes for their assigned, active carriers through the existing order endpoints.

The Order Service stores service configurations and their revision snapshots in the existing MongoDB `carrier_rate_cards` collection. It adds a unique carrier code index and extends each carrier document with `configurations`, `configurationHistory`, and an optimistic concurrency version. The MongoDB startup or one-shot deployment migration creates the index. Existing rate cards continue to provide the domestic default for a carrier until a domestic service configuration is saved.

A zone names a service’s configured origin and destination restrictions. Enter comma-separated locations or product categories to require a case-insensitive exact match with the order. Country filters use two-letter codes. Empty lists allow all values. A category restriction requires an order category. Quote dates use the current UTC day, and both effective-date endpoints are inclusive. If a service matches several zones, the service chooses the configuration with the most restrictions, then uses zone name to break ties. There is one quote per service and no currency conversion. Availability is checked before a quote is returned.

### API

Use an administrator bearer token for the configuration endpoints.

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/carriers/:id/rate-card` | Read the existing default rate card for the modal. |
| `GET /api/v1/carriers/:id/rate-card/configurations` | List current service configurations and supported ISO currency codes. |
| `POST /api/v1/carriers/:id/rate-card/configurations` | Create a service configuration. |
| `PATCH /api/v1/carriers/:id/rate-card/configurations/:configurationId` | Replace a service configuration using its current revision. |
| `PATCH /api/v1/carriers/:id/rate-card/configurations/:configurationId/status` | Activate or deactivate with `isActive` and the current `revision`. |
| `GET /api/v1/carriers/:id/rate-card/configurations/:configurationId/history?page=1&pageSize=10` | Read newest-first revision snapshots with timestamps and actors. |
| `POST /api/v1/carriers/:id/rate-card/configurations/preview` | Preview a draft with `configuration`, `shipment`, and optional UTC `shipDate`. |
| `POST /api/v1/orders/:id/rates` | Calculate quotes from the authorized order and its saved package dimensions. Legacy orders use the supplied dimensions. Ineligible services appear in `unavailableCarriers` with a reason and optional service name. |
| `POST /api/v1/orders/:id/rate` | Recalculate and confirm a quote by its rate ID. Persist the pricing breakdown on the order. |

Example configuration request:

```json
{
  "serviceName": "Priority",
  "zone": "Regional",
  "currency": "USD",
  "pricingType": "linear",
  "basePrice": 15,
  "pricePerKg": 3,
  "minimumWeightKg": 0.5,
  "maximumWeightKg": 20,
  "volumetricDivisor": 5000,
  "roundingIncrementKg": 0.5,
  "maximumDimensions": { "lengthCm": 120, "widthCm": 90, "heightCm": 90 },
  "origins": ["Austin"],
  "destinations": ["Dallas"],
  "productCategories": ["Books"],
  "deliveryDays": 2,
  "effectiveStart": "2026-12-01",
  "effectiveEnd": null,
  "isActive": true
}
```

A successful create returns the configuration, its ID, revision 1, creator and updater IDs, and timestamps. For slab pricing, use `"pricingType": "slab"` and supply `"slabs": [{"fromKg": 0, "toKg": 0.5, "price": 5}, {"fromKg": 0.5, "toKg": 1, "price": 8}]`. Each interval uses `fromKg < weight <= toKg`. Gaps are permitted and return `no_matching_slab` when reached after rounding. Duplicate or overlapping active rates for the same carrier, shipment type, service, and zone return HTTP 409.

Preview wraps the configuration above with a shipment such as `{"origin":"Austin","destination":"Dallas","productCategory":"Books","weightKg":5,"dimensions":{"lengthCm":20,"widthCm":20,"heightCm":10}}` and optional `"shipDate":"2026-12-20"`. The response contains the calculated carrier rate.

```json
{
  "price": 30,
  "currency": "USD",
  "chargeableWeightKg": 5,
  "volumetricWeightKg": 0.8
}
```

When no quote is available, preview returns a reason such as `{"reason":"unsupported_weight"}`. Configured seller quotes include the calculated price and the service rate revision.

### Calculation flow

```mermaid
flowchart TD
  A[Admin saves service base rate] --> B[Validate fields, dates and prices]
  B --> C[Check overlapping active configurations]
  C --> D[Save configuration and revision atomically in MongoDB]
  E[Seller requests rates for their order] --> F[Authorize order and active carrier assignments]
  F --> G{Carrier has configured service rates}
  G -->|No| H[Request legacy quote from Carrier Mock]
  G -->|Yes| I[Check effective dates, route, category and dimensions]
  I --> J[Calculate actual and volumetric weight, then apply minimum and rounding]
  J --> K[Check maximum weight and calculate linear or slab price]
  K --> L[Check carrier transport availability]
  I -->|Ineligible| M[Return service reason]
  J -->|Weight exceeds limit| M
  K -->|Slab gap| M
  H --> O[Group quotes by currency and return]
  L --> O
  O --> P[Recalculate when seller selects a rate]
  P --> Q[Save selected price and breakdown on the order]
  Q --> R[Generate label using the confirmed quote]
```

Configured quotes calculate money in ISO currency minor units. A confirmed quote uses its stored price and revision for label generation. Legacy quotes retain their existing volumetric factor and route multiplier.

### Implementation files

| Area | Files |
| --- | --- |
| MongoDB schema | `server/models/CarrierRateCard.js`, `server/models/Order.js`, `server/db/mongo.js` |
| Rate storage and calculation | `server/repositories/carrierRateCardRepository.js`, `server/repositories/orderRepository.js`, `server/services/carrierBaseRateService.js`, `server/services/carrierRatePricing.js`, `server/services/rateMoney.js`, `server/services/rateService.js` |
| API, auth wiring and shipment integration | `server/app.js`, `server/index.js`, `server/routes/carriers.js`, `server/routes/webhooks.js`, `server/graphql/schema.graphql`, `server/utils/commons.js`, `server/utils/validations.js`, `server/services/carrierClient.js`, `server/services/shipmentService.js` |
| Carrier Mock | `carrier-mock/rates.js`, `carrier-mock/server.js` |
| Admin and seller UI | `client/src/components/RateConfigurationDialog.tsx`, `client/src/components/CarrierBaseRatePanel.tsx`, `client/src/components/FulfilmentPanel.tsx`, `client/src/components/SellerDashboard.tsx`, `client/src/components/AdminOrderEditForm.tsx`, `client/src/App.css` |
| Client API and formatting | `client/src/api/rateConfigurations.ts`, `client/src/api/orders.ts`, `client/src/types/order.ts`, `client/src/utils/rateDisplay.ts`, `client/src/utils/errorHandler.ts` |
| Tests and documentation | `server/test/unit/carrierBaseRates.test.js`, `server/test/integration/database.integration.test.js`, `carrier-mock/test/server.test.js`, `docs/endtoend.md` |

## Domestic and international order creation

Both roles use the same **Create a shipping order** form in `SellerDashboard.tsx`. An Admin selects an active seller. A Seller uses their own account. The form loads the catalog through `GET /api/v1/products`. **Add a product** calls `POST /api/v1/products` with a name and category. An Admin can pass `sellerId` in the catalog query. A Seller can access only their own catalog. The order stores the product ID and a snapshot of its name and category.

### Successful shipment flow

| Step | Domestic | International |
| --- | --- | --- |
| 1. Enter the order | Enter the sender and receiver addresses, select the seller's product and quantity, and enter package count, total weight and dimensions. Matching country codes display **Domestic**. | Different country codes display **International**. Save the order, then use **Edit order** to enter the product description, HS code, country of origin, declared value and currency, purpose, and any required Incoterm or tax identifiers. |
| 2. Save the order | `createOrder` sends the draft and idempotency key to `POST /graphql`. REST clients can send the same fields to `POST /api/v1/orders` with the `Idempotency-Key` header. `validateShipmentDetails` validates both addresses, normalizes the country codes, and derives `DOMESTIC` on the server. | The same backend derives `INTERNATIONAL`. Create Order can save an international draft without a declaration. The APIs validate any declaration supplied on creation, and the existing order editor saves the completed declaration before rate comparison. Structured payloads use `senderAddress`, `receiverAddress`, `dimensions`, `productId` and `productQuantity`, plus `customs` when supplying the international declaration. The create APIs also take `origin` and `destination` for legacy callers. Structured orders save the address cities as their route. |
| 3. Compare rates | `getCarrierRates` calls `POST /api/v1/orders/:id/rates`. The server checks the order owner's active assignments, carrier route and package policies, and applicable rate configurations. Integrated carriers without a domestic configuration can still offer their default domestic quote. | The carrier needs an explicitly supported origin and destination and an international rate configuration. `carrierRejection` checks service, limits, product restrictions and destination-specific requirements. Shipping includes configured surcharges and customs processing fees. Estimated duties and taxes appear separately in `pricingBreakdown.estimatedDutiesAndTaxes` in the quote currency. |
| 4. Confirm the rate | `selectCarrierRate` calls `POST /api/v1/orders/:id/rate`. `selectRate` recalculates the quote before saving the selected service, package dimensions and price breakdown. | The same confirmation applies. Changing the address, declaration, product or package invalidates the previous rate and requires a new comparison. |
| 5. Generate the label and documents | `createShippingLabel` calls `POST /api/v1/orders/:id/shipments/labels`. `createLabel` reserves the order, checks the current policy and carrier assignment, requests the carrier label, and saves one shipment record. | `createCustomsDocuments` generates a commercial invoice for a sale and any documents required by the carrier's destination rule before requesting the label. Use **Download commercial invoice** or **Download customs declaration** to open the saved printable HTML file. |
| 6. View and track | Both dashboards display the type in the list and details. The shipment filters use server-side pagination in `GET /api/v1/search/orders`. | The same tracking and manifest flow continues. Label and manifest events use SQS and S3 through the Tracking Service when configured. Dashboard updates continue through the existing projection and Socket.IO. |

The authenticated `GET /api/v1/orders/:id/shipment/documents/:type` now accepts `commercial-invoice` and `customs-declaration` for generated documents. The default is an HTML attachment. `?format=preview` returns JSON containing the filename and generated HTML.

### Configure international services as Admin

1. In **Carriers**, edit an integrated carrier and select **Configure supported routes and services**. Enable the applicable shipment types and enter the carrier's countries, supported services, package limits, and product restrictions. International service requires explicit origin and destination lists.
2. Set customs requirements for each international destination. The carrier API stores them in `shippingCapabilities.destinationRules`, keyed by destination country. Required fields can include `incoterm`, `senderTaxId`, `receiverTaxId` and `customsReference`. Document options are `commercial-invoice` and `customs-declaration`.
3. Add an international rate configuration for the matching service. Set the zone, country filters, currency, base and weight-based rate, and effective dates. `surcharge` and `customsProcessingFee` contribute to shipping. `estimatedDutiesAndTaxes` is a configured estimate outside the shipping price. Preview requests can include `shipment.senderCountryCode` and `shipment.receiverCountryCode` to check a route.
4. Assign the active carrier to each eligible seller in the Admin seller configuration.

### Failure and retry paths

| Condition | Result and recovery |
| --- | --- |
| Invalid country, incomplete address, or invalid package | The draft is rejected. Use ISO 3166-1 alpha-2 codes and enter the required address and package fields. Address checks validate structure and selected postal formats. |
| Missing customs data or malformed HS code | Rate comparison requires a declaration. Complete it in **Edit order** with a 6–10 digit HS code. Carrier-specific tax IDs and Incoterms are checked during rate comparison and again before label generation. |
| No active carrier, unsupported destination or package, or restricted product | No ineligible quote can be selected. Check the seller's assignments, route policy, product category or HS code, package weight and dimensions. |
| Wrong seller's product or carrier, or stale selected quote | The server rejects the operation. Choose a product from the order's seller and request fresh rates. Admin reassignment of a structured order requires a matching catalog product belonging to the receiving seller. |
| Carrier API or rate calculation failure | Eligible quotes from other carriers can still be used. The response reports unavailable services or returns a retryable error when quoting fails. |
| Commercial invoice or customs declaration failure | The service releases the label reservation before contacting the carrier. Correct the order data or retry after resolving the document error. |
| Label generation or tracking queue failure | If a carrier result was saved, retrying reuses it and the same tracking event ID. Concurrent label requests are fenced by a reservation and a unique shipment per order. Once a label is saved, order edits are blocked. |
| Duplicate create request | Reuse the same key for an identical retry. REST returns HTTP 200 on replay and HTTP 201 on first creation. Reusing a key with a changed draft returns an idempotency conflict. |

The dashboard surfaces failures through `ErrorMessage`. Orders that predate address capture appear as **Unclassified** under **All Shipments**. They remain eligible for compatible legacy rates using fulfillment-time package dimensions.

### Storage and carrier coverage

PostgreSQL still owns sellers, carriers and their active assignments. The repeatable migration adds nullable `carriers.shipping_capabilities` JSONB. A null policy preserves the default domestic integration. MongoDB adds the seller-scoped `products` catalog, optional structured shipping and customs fields on orders, and generated customs documents on shipments. The deployment migration initializes the catalog index with the existing MongoDB indexes. Historical country codes stay unset because the previous route strings do not establish a shipment type.

SwiftShip, ParcelPost, and GreenFreight are mock integrations. ShipHub can simulate configured international services and generate printable commercial invoices and customs declarations. Real carrier purchasing, live duty and tax determination, postal address verification, HS commodity classification, carrier-specific document formats and electronic customs submission require a provider integration or separately maintained data.
