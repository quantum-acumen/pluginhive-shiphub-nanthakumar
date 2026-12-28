# ShipHub architecture and end-to-end flows

## Diagram legend

| Symbol or style | Meaning |
| --- | --- |
| Rounded terminal | Start, end, or outcome |
| Rectangle | Process or action |
| Diamond | Decision with **Yes** and **No** branches |
| Cylinder | Database, cache, or object storage |
| Solid arrow | Synchronous call, response, or local processing step |
| Dashed arrow | Queued work, real-time push, or background telemetry |

| Color | Component |
| --- | --- |
| Blue | React frontend and user actions |
| Green | Backend services, including Carrier Mock |
| Purple | MongoDB, PostgreSQL, and Redis |
| Amber | AWS infrastructure, queues, and S3 |
| Teal | Metrics, traces, monitoring, and alarms |
| Slate | GitHub Actions, Docker Compose, and operator actions |

## System architecture

The Order Service owns authentication, orders, and shipment status. The Tracking Service owns its event ledger and document index. Carrier Mock implements the external carrier API boundary for quotes, labels, and signed shipment updates. PostgreSQL holds seller-to-carrier permissions, and the Order Service checks them before using Redis or calling a carrier.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Web["React web app"] --> AuthContext["AuthContext and protected routes"]
    AuthContext -->|"Authenticated REST and GraphQL"| Order["Order Service"]
    Order -.->|"Socket.IO status updates"| Web
    Order -->|"Users, orders, shipments and dashboard reads"| Mongo[("MongoDB")]
    Mongo -.->|"Pending order and shipment revisions"| DashboardWorker["Dashboard projection in Order Service"]
    DashboardWorker -->|"Write order_status_view"| Mongo
    Mongo -.->|"Pending search changes from the view"| Indexer["Search projection in Order Service"]
    Indexer -->|"Versioned documents keyed by order ID"| Search[("Local OpenSearch")]
    Order -->|"Rank customer and product matches"| Search
    Order -->|"Sellers, carriers and seller_carriers"| OrderDB[("Order PostgreSQL")]
    Order -->|"Seller-scoped quotes and invalidation"| Redis[("Redis")]
    Order -->|"Quotes and labels"| Carrier["External carrier APIs via Carrier Mock"]
    Carrier -->|"HMAC-signed webhook"| Order
    Order -.->|"Tracking and document events"| Queue["AWS SQS tracking queue"]
    Queue -.->|"Long-poll delivery"| Tracking["Tracking Service"]
    Queue -.->|"Redrive policy"| DLQ["AWS SQS dead-letter queue"]
    Tracking -->|"Authenticated status callback"| Order
    Order -->|"Request presigned document links"| Tracking
    Tracking -->|"Event ledger and document index"| TrackingDB[("Tracking PostgreSQL")]
    Tracking -->|"Document objects and presigned URLs"| S3[("Private AWS S3 bucket")]
    Order -.->|"Metrics and traces"| Obs["Prometheus, Grafana, Jaeger"]
    Tracking -.->|"Metrics and traces"| Obs
    Queue -.-> AWSMon["Amazon CloudWatch"]
    DLQ -.-> AWSMon
    class Web,AuthContext frontend
    class Order,Carrier,Tracking,DashboardWorker,Indexer backend
    class Mongo,OrderDB,Redis,TrackingDB,Search data
    class Queue,DLQ,S3 aws
    class Obs,AWSMon monitoring
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

## Master end-to-end flow

The master diagram shows the path with the AWS tracking queue configured. The module diagrams expand validation failures, degraded behavior, and retries.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Start"]) --> SignIn["Sign in with email and password"]
    SignIn --> Auth["Order Service validates credentials"]
    Auth --> Valid{"Credentials valid?"}
    Valid -->|No| Unauthorized["Return 401 and show sign-in error"]
    Unauthorized --> SignIn
    Valid -->|Yes| SetupRequired{"Seller password setup required?"}
    SetupRequired -->|Yes| SetupToken["Issue password-change token only"]
    SetupToken --> Setup["Seller sets and confirms a new password"]
    Setup -->|"Password saved"| SignIn
    SetupRequired -->|No| Token["Issue access JWT"]
    Token --> Dashboard["Open Admin or Seller dashboard"]
    Dashboard --> Admin{"Admin role?"}
    Admin -->|Yes| Manage["Manage seller accounts, carriers and permissions"]
    Admin -->|No| Create["Create assigned or seller-owned order"]
    Manage --> Permissions[("Manage assignments in Order PostgreSQL")]
    Manage --> Cancel["Request cancellation of an eligible order"]
    Cancel --> CancelAudit[("Store cancellation and audit in MongoDB")]
    Permissions --> Create
    Create --> Save[("MongoDB stores Pending order")]
    Save --> Allowed{"Any active permitted carriers?"}
    Allowed -->|No| NoCarriers(["Show carrier assignment message"])
    Allowed -->|Yes| Quote["Compare authorised cached or live quotes and select a rate"]
    Quote --> Ship["Revalidate the carrier and generate the label and manifest"]

    Ship -.->|"Document events"| Queue["AWS SQS tracking queue"]
    Ship --> Carrier["Carrier reports shipment milestones"]
    Carrier -->|"HMAC-signed webhook"| Ingest["Order Service validates and publishes event"]
    Ingest -.->|"Tracking event"| Queue
    Ingest -->|"After SQS acknowledges receipt"| Accepted(["202 Accepted"])
    Queue -.-> Worker["Tracking Service consumes event"]
    Worker --> Document{"Document event?"}
    Document -->|Yes| Store[("Store private document in S3")]
    Document -->|No| Update["Apply status through private Order Service API"]
    Update --> ViewDB[("Update shipment and order in MongoDB")]
    ViewDB -.->|"Socket.IO push"| Refresh["Frontend refreshes order and shipment"]
    Store --> Ledger[("Record completion in Tracking PostgreSQL")]
    ViewDB --> Ledger
    Ledger --> Delete["Delete SQS message"]
    Delete --> Complete(["Event complete"])
    Worker -.->|"Processing fails"| Retry["Message stays in SQS for retry"]
    Retry -.->|"Visibility timeout expires with attempts remaining"| Queue
    Retry -.->|"Receive limit reached"| Dead["SQS dead-letter queue"]
    Dead -.-> Alarm["CloudWatch alarm and operator investigation"]

    class SignIn,Unauthorized,Setup,Dashboard,Create,Quote,Refresh,Manage,NoCarriers frontend
    class Auth,Valid,SetupRequired,SetupToken,Token,Ship,Carrier,Ingest,Worker,Document,Update,Admin,Cancel,Allowed backend
    class Save,ViewDB,Ledger,Permissions,CancelAudit data
    class Queue,Store,Delete,Retry,Dead aws
    class Alarm monitoring
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

## A. Authentication

The login page supplies the public key. The browser submits RSA-OAEP ciphertext, the email, and a timestamp in one login request. The Order Service checks freshness and rejects reused ciphertext before verifying the password.

When an Admin creates a seller account or issues a replacement temporary password, the Order Service hashes the password and marks the account as requiring setup. Signing in with that password returns a 15-minute password-change token. Protected APIs require a separate access JWT, which the seller receives after setting a new password and signing in again. Existing sellers keep their current sign-in flow until an Admin issues a temporary password.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Start"]) --> Form["Enter email and password"]
    Form --> Encrypt["Encrypt password with public key in the page"]
    Encrypt --> Submit["POST /api/v1/auth/login"]
    Submit --> Envelope{"Encrypted request accepted?"}
    Envelope -->|No| Denied["Return 401 Unauthorized"]
    Envelope -->|Yes| Read[("Read MongoDB user credentials")]
    Read --> Verify{"Password, active account, and role valid?"}
    Verify -->|No| Denied
    Verify -->|Yes| Seller{"Seller account?"}
    Seller -->|Yes| SellerRef[("Look up linked seller in Order PostgreSQL")]
    SellerRef --> Linked{"Linked seller exists?"}
    Linked -->|No| Denied
    Linked -->|Yes| SetupRequired{"Password setup required?"}
    SetupRequired -->|No| Token["Generate access JWT and return user profile"]
    Seller -->|No| Token
    Token --> Session["Store access JWT in session storage"]
    Session --> Admin{"Admin role?"}
    Admin -->|Yes| AdminHome(["Open Admin dashboard"])
    Admin -->|No| SellerHome(["Open Seller dashboard"])
    Denied --> Error["Show sign-in error"]
    Error --> Form

    SetupRequired -->|Yes| SetupToken["Issue password-change token only"]
    SetupToken --> NewPassword["Open Set New Password"]
    NewPassword --> Match{"Passwords match and meet length rules?"}
    Match -->|No| Correct["Show validation error"]
    Correct --> NewPassword
    Match -->|Yes| Change["Encrypt both fields and POST /api/v1/auth/password/change"]
    Change --> Authorized{"Password-change session valid for this seller?"}
    Authorized -->|No| SignInAgain["Return 401 and ask seller to sign in again"]
    SignInAgain --> Form
    Authorized -->|Yes| Strong{"New password passes validation and differs from the temporary password?"}
    Strong -->|No| Correct
    Strong -->|Yes| SavePassword[("Atomically replace password hash, clear setup flag, and rotate password version in MongoDB")]
    SavePassword --> Saved{"Password updated?"}
    Saved -->|No| SaveError["Show error and require a fresh sign-in if the session is stale"]
    Saved -->|Yes| Success["Return 204, clear setup session, and show sign-in success message"]
    Success --> Form

    class Form,Encrypt,Submit,Session,Admin,AdminHome,SellerHome,Error,NewPassword,Match,Correct,Change,SignInAgain,SaveError,Success frontend
    class Envelope,Denied,Verify,Seller,Linked,SetupRequired,SetupToken,Token,Authorized,Strong,Saved backend
    class Read,SellerRef,SavePassword data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

The seller enters **New Password** and **Confirm Password**. The new password must have at least 15 characters, pass the server's strength checks, and differ from the temporary password. After MongoDB commits the replacement, the temporary password and password-change token can no longer be used. The Admin dashboard path continues to use the normal access JWT flow.

## B. Order management

The browser creates orders through GraphQL. The API uses the authenticated seller ID for seller-owned orders and checks the chosen seller when an Admin assigns an order.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Start with signed-in user"]) --> Role{"Admin?"}
    Role -->|Yes| Choose["Select an active seller or create a seller account"]
    Choose --> Check[("Check seller reference in Order PostgreSQL and account in MongoDB")]
    Check --> Active{"Seller eligible for assignment?"}
    Active -->|No| SellerError["Show seller creation or assignment error"]
    SellerError --> Choose
    Active -->|Yes| AdminForm["Enter order details and assign selected seller"]
    Role -->|No| SellerForm["Enter details for own order"]
    AdminForm --> Submit["Submit GraphQL createOrder with idempotency key"]
    SellerForm --> Submit
    Submit --> Validate{"Ownership and order details valid?"}
    Validate -->|No| FormError(["Show fields or assignment to correct"])
    Validate -->|Yes| Key{"Idempotency key already used?"}
    Key -->|Yes| Match["Compare the request with the stored hash"]
    Match -->|Matching hash| Existing(["Display existing order and current status"])
    Key -->|No| Store[("Insert Pending order in MongoDB")]
    Store --> Saved{"Order saved?"}
    Saved -->|Yes| Pending(["Display new order as Pending"])
    Saved -->|No| Concurrent{"Concurrent insert with the same key?"}
    Concurrent -->|Yes| Match
    Concurrent -->|No| Failed(["Show save failure"])

    class Role,Choose,SellerError,AdminForm,SellerForm,Submit,FormError,Existing,Pending,Failed frontend
    class Active,Validate,Key,Match,Saved,Concurrent backend
    class Check,Store data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

### Why order creation can return an idempotency conflict

An idempotency key identifies one attempt to create an order, including retries. Suppose a seller submits an order for **one package** and loses the response after MongoDB saves it. Resending the same key and details lets ShipHub return the saved order. If the retry specifies **two packages**, returning the first order would silently ignore the change, and inserting another could create a duplicate. ShipHub rejects the second request and leaves the saved order intact.

| Create request | REST outcome |
| --- | --- |
| First valid request with a new key | HTTP 201 and `Idempotency-Replayed: false` |
| Same key and same normalized create details | HTTP 200, the existing order in its current state, and `Idempotency-Replayed: true` |
| Same key with different normalized details or a different assigned seller | HTTP 409 with `error.code` set to `IDEMPOTENCY_CONFLICT` |
| Valid create without a key | Each submission can create an order. The service cannot identify a retry. |

REST accepts the optional `Idempotency-Key` header on `POST /api/v1/orders`. The browser uses the GraphQL `createOrder` mutation and passes the key as an argument. Both call the same order service. For a GraphQL execution conflict, the HTTP response is 200 and the client reads `errors[0].extensions.code`. [REST controller](../server/controllers/orderController.js) · [GraphQL resolver](../server/graphql/resolvers.js) · [GraphQL response handler](../server/graphql/index.js)

**How ShipHub recognizes the request.** The service validates the input and hashes the JSON representation of the normalized create fields and effective seller ID with SHA-256. This includes customer, optional product, route, shipment and delivery dates, package count, and weight. Trimming text and normalizing dates before hashing makes equivalent inputs compare consistently. On a retry, the service compares against the original stored hash even if the order's status has since changed. [Validation](../server/utils/validations.js) · [Create flow](../server/services/orderService.js) · [Hash and replay comparison](../server/utils/commons.js)

**How concurrent retries are handled.** Two requests can both read before either inserts. MongoDB enforces a unique sparse index on the key across the orders collection. If an insert loses that race, the service handles duplicate-key error 11000, looks up the winning order, and applies the same hash comparison. Only a successful insert increments the order-creation counter. Order deletion explicitly clears the key and hash, so that key can subsequently be used again. [Order schema](../server/models/Order.js) · [Order repository](../server/repositories/orderRepository.js) · [Replay, conflict, and concurrent-create tests](../server/test/unit/orders.test.js)

**What the caller should do.** After a timeout, retry the original input with the same key. To correct an existing order, use the edit flow if the order is eligible. Generate a fresh key for an intentional new order. The browser keeps a UUID in the mounted form across failed submissions, clears it when order details change, and clears it after success. The Admin seller selector updates separate state, so changing only the seller after an uncertain submission can reuse the previous key and trigger this conflict. [Order form](../client/src/components/SellerDashboard.tsx)

**Ownership limitation.** The replay lookup uses the global key and checks the original request hash. It returns the current order without rechecking its current owner. A reassigned order therefore needs an additional ownership check on seller replays. The search endpoint already rechecks current ownership when it loads ranked results. [Replay lookup](../server/repositories/orderRepository.js) · [Order service](../server/services/orderService.js)

### Dashboard reads and order search

The seller's unfiltered Orders page reads the MongoDB `order_status_view`. A background worker applies order and shipment revisions to that view. Admins load their unfiltered list through GraphQL. Typing a customer or product name in either list sends an authenticated `GET /api/v1/search/orders?q=…`. Clearing the field restores the role's unfiltered list. [Orders page](../client/src/components/SellerDashboard.tsx) · [Browser API](../client/src/api/orders.ts) · [Dashboard projection](../server/services/dashboardProjection.js)

Structured search filters use MongoDB directly. For free text, OpenSearch ranks up to 1,000 candidate IDs using fuzzy matches on customer and product names. The service applies the signed-in seller's scope and loads live orders from MongoDB before pagination. This last check hides transferred or deleted orders even while the search index is catching up. If free-text search is unavailable, the endpoint returns HTTP 503 with `ORDER_SEARCH_UNAVAILABLE`. Structured queries can still run. [Search service](../server/services/orderService.js) · [MongoDB filters](../server/repositories/orderRepository.js) · [OpenSearch query](../server/services/orderSearchIndex.js)

The search worker reads pending changes from the dashboard view and writes each document under its MongoDB order ID. It waits for an OpenSearch refresh before acknowledging the indexed revision. A newly created order can therefore appear in a database query before a typo search finds it. Prometheus exposes `shiphub_projection_lag_seconds` for dashboard updates and `shiphub_search_index_lag_seconds` for pending search updates. [Indexing worker](../server/services/orderSearchProjection.js) · [Metrics](../observability/metrics.js) · [Local evidence and production decision](iteration-9.md)

## C. Carrier rate comparison

The service queries the seller’s active assigned integrations in parallel on a cache miss. The supported integrations are SwiftShip, ParcelPost, and GreenFreight. Retry and circuit decisions apply per carrier. A breaker opens after three consecutive failed operations and allows one half-open probe after 15 seconds.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Start with a Pending order"]) --> Form["Enter length, width, and height in cm"]
    Form --> Check{"Order scope and dimensions valid?"}
    Check -->|No| Fix["Show validation or order error"]
    Fix --> Form
    Check -->|Yes| Permissions[("Read active carrier assignments from PostgreSQL")]
    Permissions --> Allowed{"Any active permitted carriers?"}
    Allowed -->|No| Unassigned(["Show no-active-carriers message"])
    Allowed -->|Yes| Lookup[("Look up seller and carrier scoped rate key in Redis")]
    Lookup --> Hit{"Cached result returned?"}
    Hit -->|Yes| Recheck["Recheck current permissions"]
    Recheck --> Show["Display authorised rates"]
    Hit -->|No| Parallel["On miss or Redis failure, start parallel carrier lookups"]

    Parallel --> Gate{"Breaker permits request or recovery probe?"}
    Gate -->|No| Unavailable["Mark this carrier unavailable"]
    Gate -->|Yes| Call["Call Carrier Mock POST /rates"]
    Call --> OK{"Carrier call succeeded?"}
    OK -->|Yes| Success["Collect quote and reset failures or close recovered breaker"]
    OK -->|No| Retry{"Retryable failure on first attempt?"}
    Retry -->|Yes| Backoff["Wait 100 ms"]
    Backoff --> Call
    Retry -->|No| Record["Record failure and open or reopen breaker when required"]
    Record --> Unavailable
    Success --> Merge["Aggregate results and sort quotes by price"]
    Unavailable --> Merge

    Merge --> All{"All carrier calls succeeded?"}
    All -->|Yes| Cache[("Cache full result in Redis for 60 s when available")]
    Cache -->|"Continue even if cache write fails"| Recheck
    All -->|No| Any{"Any quotes available?"}
    Any -->|No| NoRates["Show 503 and allow retry"]
    NoRates --> Form
    Any -->|Yes| Partial["Report unavailable carriers with the partial result"]
    Partial --> Recheck

    Show --> Choose["Select a carrier rate"]
    Choose --> Current{"Quote still available on recheck?"}
    Current -->|No| Refresh["Show 409 for stale quote and request fresh rates"]
    Refresh --> Form
    Current -->|Yes| Save[("Save selected rate in MongoDB")]
    Save --> End(["Rate selected"])

    class Form,Fix,Show,NoRates,Choose,Refresh,Unassigned frontend
    class Check,Hit,Parallel,Gate,Call,OK,Retry,Backoff,Record,Success,Unavailable,Merge,All,Any,Partial,Current backend
    class Permissions,Lookup,Cache,Save data
    class Allowed,Recheck backend
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

## D. Shipment creation and delivery

Label and manifest requests are synchronous. With the tracking queue configured, the Order Service saves each reference before publishing its event. The documents become downloadable after asynchronous storage and indexing.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Start with a selected carrier rate"]) --> Label["Request label through Order Service"]
    Label --> Eligible{"Order eligible and selected carrier permitted, or label already saved?"}
    Eligible -->|No| LabelError
    Eligible -->|Yes| Ready{"Label created by carrier or already saved?"}
    Ready -->|No| LabelError(["Show missing rate or carrier error"])
    Ready -->|Yes| ShipDB[("Save or reuse shipment, label reference, and tracking number in MongoDB")]
    ShipDB --> LabelEvent["Publish label-created event and await SQS acknowledgement"]
    LabelEvent --> LabelSent{"Publish succeeded?"}
    LabelSent -->|No| LabelRetry["Return 503 and retry label request"]
    LabelRetry --> Label
    LabelSent -->|Yes| LabelAvailable["Return label and tracking number"]
    LabelAvailable --> Manifest["Request manifest"]
    Manifest --> CanManifest{"Manifest generated or already saved?"}
    CanManifest -->|No| ManifestError(["Show missing label or state conflict"])
    CanManifest -->|Yes| ManifestDB[("Save or reuse manifest reference in MongoDB")]
    ManifestDB --> ManifestEvent["Publish manifest-created event and await SQS acknowledgement"]
    ManifestEvent --> ManifestSent{"Publish succeeded?"}
    ManifestSent -->|No| ManifestRetry["Return 503 and retry manifest request"]
    ManifestRetry --> Manifest
    ManifestSent -->|Yes| ManifestAvailable["Return manifest reference"]

    LabelEvent -.->|"Accepted label event"| Queue["SQS delivers document events"]
    ManifestEvent -.->|"Accepted manifest event"| Queue
    Queue -.-> Worker["Tracking Service processes label or manifest"]
    Worker --> S3[("Write private JSON object to S3")]
    S3 --> Index[("Save document metadata in Tracking PostgreSQL")]
    Index --> Stored(["Document available through presigned URL"])
    Worker -.->|"Processing fails"| Retry(["Retry or DLQ via flow F"])

    ManifestAvailable -->|"Manual update or carrier event"| Pickup["Picked Up"]
    Pickup --> Transit["In Transit"]
    Transit --> Delivery["Out for Delivery"]
    Delivery --> Delivered(["Delivered"])
    Transit -->|"Allowed direct delivery event"| Delivered
    Pickup -->|"Carrier reports exception"| Exception["Exception"]
    Transit -->|"Carrier reports exception"| Exception
    Delivery -->|"Carrier reports exception"| Exception
    Exception --> Resume{"Carrier reports resumed transit?"}
    Resume -->|Yes| Transit
    Resume -->|No| Hold(["Remain in Exception pending next valid event"])
    Exception -->|"Carrier cancels shipment"| Cancelled(["Cancelled"])

    class Manifest,LabelRetry,ManifestRetry frontend
    class Eligible,Label,Ready,LabelEvent,LabelSent,LabelAvailable,CanManifest,ManifestEvent,ManifestSent,ManifestAvailable,Worker,Pickup,Transit,Delivery,Delivered,Exception,Resume,Hold,Cancelled backend
    class ShipDB,ManifestDB,Index data
    class Queue,S3,Retry aws
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

The manual pickup endpoint requires a manifest. Carrier webhooks follow the shipment transition table, which also accepts some transitions directly from **LabelCreated**. The order shows **In Transit** during active shipment milestones and uses **Delivered** or **Cancelled** for terminal states.

## E. Asynchronous tracking events

HTTP 202 confirms that SQS acknowledged the event. The Tracking Service applies the event later. If the queue is disabled, the webhook route applies the event synchronously and returns HTTP 200 on success.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Carrier Mock has a tracking update"]) --> Sign["Sign raw JSON with HMAC-SHA256"]
    Sign -->|"POST carrier webhook"| Verify{"Signature valid?"}
    Verify -->|No| Unauthorized(["Return 401 for invalid signature"])
    Verify -->|Yes| Config{"Queue configured?"}
    Config -->|No| Sync["Process event synchronously through shipment service"]
    Sync --> SyncOK{"Event applied or already processed?"}
    SyncOK -->|Yes| OK200(["Return 200"])
    SyncOK -->|No| RejectSync(["Return processing error"])

    Config -->|Yes| Valid{"Event fields valid?"}
    Valid -->|No| Bad(["Return 400"])
    Valid -->|Yes| Publish["Send versioned event to AWS SQS"]
    Publish --> Confirm{"SQS accepted the message?"}
    Confirm -->|No| Unavailable["Return 503 to Carrier Mock"]
    Unavailable --> Budget{"Webhook retry attempts remain?"}
    Budget -->|Yes| Wait["Wait with exponential backoff"]
    Wait --> Sign
    Budget -->|No| Failed(["Report webhook delivery failure"])
    Confirm -->|Yes| Enqueued["Event is queued"]
    Enqueued --> Accepted(["Return HTTP 202 to Carrier Mock"])
    Enqueued -.-> Queue["SQS tracking queue"]
    Queue -.-> Worker["Tracking Service validates event envelope"]
    Worker --> Ledger[("Look up or record event ID in Tracking PostgreSQL")]
    Worker -.->|"Invalid envelope or ledger error"| Retry
    Ledger --> Duplicate{"Event already completed?"}
    Duplicate -->|Yes| Delete["Delete SQS message with current receipt handle"]
    Duplicate -->|No| Callback["POST /internal/events/carrier with internal secret"]
    Callback --> Apply{"Callback authorized and transition valid or duplicate?"}
    Apply -->|No| Retry(["Keep message for retry via flow F"])
    Apply -->|Yes| Mongo[("Apply shipment milestone and reconcile order status in MongoDB")]
    Mongo --> Respond["Emit status and return success to Tracking Service"]
    Respond -.->|"Socket.IO to owning seller and admins"| UI["Refresh frontend order list and matching open detail"]
    Respond --> Completed[("Mark event completed in Tracking PostgreSQL")]
    Completed -.->|"Ledger write fails"| Retry
    Completed --> Delete
    Delete --> Done(["Message acknowledged"])

    class UI frontend
    class Sign,Verify,Config,Sync,SyncOK,Valid,Confirm,Unavailable,Budget,Wait,Worker,Duplicate,Callback,Apply,Respond backend
    class Ledger,Mongo,Completed data
    class Publish,Enqueued,Queue,Retry,Delete aws
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

## F. Error handling and retry

SQS redelivery handles worker failures after enqueue. Carrier Mock retries HTTP delivery separately before acceptance. If deleting a successfully processed message fails, the completed ledger entry lets the next receive skip its side effects and attempt deletion again.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["SQS message available"]) -.-> Receive["Tracking Service receives message"]
    Receive --> Hidden["SQS hides message during processing, 60 s by default"]
    Hidden --> Process["Validate and process event or recognize completed duplicate"]
    Process --> OK{"Processing succeeded?"}
    OK -->|Yes| Delete["Delete SQS message"]
    Delete --> Deleted{"Delete succeeded?"}
    Deleted -->|Yes| Done(["End"])
    Deleted -->|No| Fail["Log failure and leave message undeleted"]
    OK -->|No| Fail
    Fail --> Timeout["Wait for visibility timeout to expire"]
    Timeout --> Limit{"Receive limit reached?"}
    Limit -.->|No| Start
    Limit -.->|Yes| DLQ["SQS moves message to DLQ, default receive limit 5"]
    DLQ -.-> CloudWatch["CloudWatch evaluates DLQ depth"]
    CloudWatch --> Alarm["Alarm when a message is visible in DLQ"]
    Alarm --> Inspect["Inspect event ID, correlation ID, payload, and logs"]
    Inspect --> Fixed{"Cause resolved and event safe to replay?"}
    Fixed -->|No| Hold(["Retain for investigation"])
    Fixed -->|Yes| Redrive["Operator redrives message to source queue"]
    Redrive -.-> Start

    class Receive,Process,OK,Fail backend
    class Hidden,Delete,Deleted,Timeout,Limit,DLQ aws
    class CloudWatch,Alarm monitoring
    class Inspect,Fixed,Hold,Redrive operations
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

## G. Monitoring and observability

Prometheus collects metrics and evaluates its alert rules. Grafana queries Prometheus. OpenTelemetry exports traces to Jaeger and propagates trace context through SQS and the private callback. CloudWatch evaluates AWS queue metrics independently.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Services are running"]) --> Order["Order Service"]
    Start --> Tracking["Tracking Service"]
    Order --> OM["Expose Order Service /metrics"]
    Tracking --> TM["Expose Tracking Service /metrics"]
    Prom["Prometheus"] -.->|"Scrape every 15 s"| OM
    Prom -.->|"Scrape every 15 s"| TM
    Graf["Grafana"] -->|"Query metrics"| Prom
    Graf --> View(["View order volume, webhook latency, HTTP errors, and queue depth"])

    Order -.-> Trace["OpenTelemetry instrumentation"]
    Tracking -.-> Trace
    Trace -.->|"OTLP export"| Jaeger["Jaeger"]
    Jaeger --> TraceView(["Inspect distributed HTTP and SQS traces"])

    Prom --> PR{"Scrape down for 1 min or at least 100 visible source messages for 5 min?"}
    PR -->|Yes| PA(["Prometheus rule fires"])
    PR -->|No| Next["Evaluate on next interval"]
    Next --> Prom

    Queue["SQS source queue and DLQ"] -.->|"Visible message metrics"| CW["CloudWatch"]
    CW --> CR{"Source queue at least 100 for five 1-min periods, or DLQ above zero?"}
    CR -->|Yes| CA(["CloudWatch alarm enters ALARM"])
    CR -->|No| CNext["Evaluate on next AWS period"]
    CNext --> CW

    class Order,Tracking,OM,TM backend
    class Queue aws
    class Prom,Graf,View,Trace,Jaeger,TraceView,PR,PA,Next,CW,CR,CA,CNext monitoring
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

The repository defines Prometheus rules and CloudWatch alarm states. External notification routing requires separate configuration.

## H. Deployment and CI

GitHub Actions verifies pushes and pull requests. Docker Compose runs the application services. CloudFormation separately provisions queues, private S3 storage, IAM roles, and CloudWatch alarms.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Start with application changes"]) --> Push["Developer pushes code or opens a pull request"]
    Push --> CI["GitHub Actions starts CI with PostgreSQL and MongoDB"]
    CI --> Setup["Set up Node 22 and install backend and frontend dependencies"]
    Setup --> Verify["Lint backend, build frontend, and validate PostgreSQL migrations and rollback"]
    Verify --> Tests["Run unit, API integration, shipping E2E, and carrier simulator tests"]
    Tests --> Pass{"All CI checks passed?"}
    Pass -->|No| Fix["Review CI logs and fix failures"]
    Fix --> Push
    Pass -->|Yes| Verified(["CI verification complete"])

    Deploy(["Start runtime setup"]) --> Infra["Deploy CloudFormation template"]
    Infra --> Provision{"AWS stack ready?"}
    Provision -->|No| CloudFix["Inspect stack events and correct configuration"]
    CloudFix --> Infra
    Provision -->|Yes| Config["Configure queue URLs, S3 bucket, and authorized AWS credentials"]
    Config --> Compose["Run docker compose up --build"]
    Compose --> Services["Start application, data stores, carrier simulator, and monitoring"]
    Services --> Health["Probe /health/live and /health/ready"]
    Health --> Ready{"Services ready?"}
    Ready -->|No| Diagnose["Inspect container logs, dependencies, and health probes"]
    Diagnose --> Health
    Ready -->|Yes| Running(["Run application smoke test and monitor health"])

    class Push,CI,Setup,Verify,Tests,Pass,Fix,Verified,Config,Compose,Services,Diagnose operations
    class Infra,Provision,CloudFix aws
    class Health,Ready,Running monitoring
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

## I. Admin and carrier management

ShipHub reuses Admin and Seller roles, AuthContext, temporary-password setup, seller profile and account status management, and order creation and assignment. The changes add an Admin Carriers tab, seller carrier permissions, permission-aware rate and label requests, and audited Admin cancellation. Sellers can see their available carriers in their own Carriers tab.

### I.1 Admin management

```mermaid
flowchart TD
    Start(["Open Admin dashboard"]) --> Role{"Admin authorised?"}
    Role -->|No| Deny(["Return 401 or 403"])
    Role -->|Yes| Menu["Manage sellers, carriers or orders"]
    Menu --> Seller["Create, edit, activate or deactivate seller"]
    Menu --> Carrier["Create, edit, activate or deactivate carrier"]
    Menu --> Orders["View orders, create or assign an order, or request cancellation"]
    Seller --> Validate{"Inputs and references valid?"}
    Carrier --> Validate
    Orders --> Validate
    Validate -->|No| Error["Show validation or conflict error"]
    Error --> Menu
    Validate -->|Yes| Save[("Save change in PostgreSQL or MongoDB")]
    Save --> Audit["Log administrative change"]
    Audit --> Done(["Refresh affected view"])
    class Start,Menu,Error,Done frontend
    class Role,Seller,Carrier,Orders,Validate,Audit backend
    class Save data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### I.2 Seller creation and carrier assignment

```mermaid
flowchart TD
    Start(["Admin opens Sellers"]) --> Pick["Select active carriers or clear the selection"]
    Pick --> New{"Creating a seller account?"}
    New -->|Yes| Existing["Use existing registration with temporary password"]
    New -->|No| Update["Update existing seller and carrier assignments"]
    Existing --> Valid{"Assignment set valid?"}
    Update --> Valid
    Valid -->|No| Error["Return 400 and keep previous assignments"]
    Error --> Pick
    Valid -->|Yes| Store[("Apply seller profile and assignment set in one PostgreSQL transaction")]
    Store --> Account{"New login account required?"}
    Account -->|Yes| User[("Create MongoDB user requiring password setup")]
    Account -->|No| Invalidate[("Invalidate Redis quote entries")]
    User --> Created{"Account created?"}
    Created -->|No| Rollback["Remove newly created seller and assignments"]
    Rollback --> Fail(["Report registration error"])
    Created -->|Yes| Invalidate
    Invalidate --> Done(["Return saved seller and assignment set"])
    class Start,Pick,Error,Done frontend
    class New,Existing,Update,Valid,Account,Created,Rollback backend
    class Store,User,Invalidate data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### I.3 Carrier creation and management

```mermaid
flowchart TD
    Start(["Admin opens Carriers"]) --> Submit["Create, edit, activate or deactivate a carrier"]
    Submit --> Valid{"Request authorised and valid?"}
    Valid -->|No| Error(["Return validation or permission error"])
    Valid -->|Yes| Save[("Update carrier record and preserve its history")]
    Save --> Active{"Carrier active?"}
    Active -->|Yes| CanAssign["Available to Admin for seller assignment"]
    Active -->|No| Skip["Unavailable for new assignments, rates and labels"]
    CanAssign --> Clear[("Invalidate Redis quote entries")]
    Skip --> Clear
    Clear --> Done(["Refresh Carriers view"])
    class Start,Submit,Done frontend
    class Valid,CanAssign,Skip backend
    class Save,Clear data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### I.4 Seller carrier permission validation

```mermaid
flowchart TD
    Start(["Open Carriers or request fulfilment"]) --> Scope{"Session and order ownership valid?"}
    Scope -->|No| Deny(["Return 401, 403 or scoped 404"])
    Scope -->|Yes| Read[("Join active assignments to active carriers in PostgreSQL")]
    Read --> Allowed{"At least one eligible carrier?"}
    Allowed -->|No| Empty(["Show empty carrier list or 409 for rates"])
    Allowed -->|Yes| Specific{"Request refers to a specific carrier?"}
    Specific -->|No| Return(["List permitted carriers and query configured integrations for rates"])
    Specific -->|Yes| Match{"Carrier permitted and integration configured?"}
    Match -->|No| Error(["Reject stale quote or label request"])
    Match -->|Yes| Proceed(["Continue fulfilment"])
    class Start,Empty frontend
    class Scope,Allowed,Specific,Match,Return,Proceed backend
    class Read data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### I.5 Seller rate comparison and selection

```mermaid
flowchart TD
    Start(["Open an eligible order"]) --> Input["Enter package dimensions"]
    Input --> Validate{"Order and dimensions eligible?"}
    Validate -->|No| Fix["Show validation or fulfilment error"]
    Fix --> Input
    Validate -->|Yes| Quote["Get permitted quotes through flow I.6 with per-carrier retries and circuit breakers"]
    Quote --> Available{"Any rates available?"}
    Available -->|No| TryAgain(["Show no rates or carrier outage message"])
    Available -->|Yes| Display["Display rates and any partial outage"]
    Display --> Select["Select a rate"]
    Select --> Current{"Quote still current and carrier permitted?"}
    Current -->|No| Retry["Return 409 and request fresh quotes"]
    Retry --> Input
    Current -->|Yes| Save[("Save the rate to the unchanged Pending order in MongoDB")]
    Save --> Done(["Rate selected"])
    class Start,Input,Fix,Display,Select,Retry frontend
    class Validate,Quote,Available,Current backend
    class Save data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### I.6 Redis caching and carrier permissions

```mermaid
flowchart TD
    Start(["Request rates or select a quote"]) --> Postgres[("Load current permissions from PostgreSQL")]
    Postgres --> Permitted{"Any active carrier assignments?"}
    Permitted -->|No| Deny(["Return 409 NO_ACTIVE_CARRIERS"])
    Permitted -->|Yes| Key["Build key from seller, sorted carrier codes and shipment inputs"]
    Key --> Lookup[("Check Redis for a full result")]
    Lookup --> Hit{"Cache hit?"}
    Hit -->|Yes| Check[("Re-read PostgreSQL permissions")]
    Hit -->|No| Query["Fetch only permitted carriers, including on Redis outage"]
    Query --> Complete{"All permitted carriers succeeded?"}
    Complete -->|Yes| Store[("Cache full response for 60 seconds")]
    Store --> Check
    Complete -->|No| Partial{"Any quotes returned?"}
    Partial -->|Yes| Check
    Partial -->|No| Error(["Return 503 for total outage"])
    Check --> Return(["Filter and return currently authorised rates"])
    Edit["Admin changes assignment or carrier"] --> Commit[("Commit new PostgreSQL permissions")]
    Commit --> Revoke[("Invalidate Redis quote keys")]
    class Start frontend
    class Permitted,Key,Hit,Query,Complete,Partial,Return,Edit backend
    class Postgres,Lookup,Check,Store,Commit,Revoke data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### I.7 Shipping label generation

```mermaid
flowchart TD
    Start(["Request label for selected rate"]) --> Cancelled{"Order cancelled?"}
    Cancelled -->|Yes| Reject(["Return 409"])
    Cancelled -->|No| Existing{"Label already saved?"}
    Existing -->|Yes| Replay["Resume saved shipment or reuse existing shipment"]
    Existing -->|No| Reserve[("Reserve eligible Pending order in MongoDB")]
    Reserve --> Valid{"Reservation and active carrier permission valid?"}
    Valid -->|No| Fail["Release acquired reservation and report conflict"]
    Valid -->|Yes| Carrier["Request label from approved carrier"]
    Carrier --> Success{"Carrier returned label?"}
    Success -->|No| Fail
    Success -->|Yes| Save[("Persist label and lock edits in MongoDB")]
    Save --> Replay
    Replay --> Reply(["Return shipment and display Label Created"])
    Replay -.->|"When tracking queue is configured"| SQS["Publish label-created event to SQS"]
    Fail --> Retry(["Correct the order or refresh rates and retry"])
    class Start,Reply,Retry frontend
    class Cancelled,Existing,Replay,Valid,Carrier,Success,Fail backend
    class Reserve,Save data
    class SQS aws
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### I.8 Admin order cancellation

```mermaid
flowchart TD
    Start(["Admin confirms cancellation"]) --> Role{"Admin authorised?"}
    Role -->|No| Deny(["Return 403"])
    Role -->|Yes| Read[("Load order and persisted shipment or label")]
    Read --> Pending{"Order Pending?"}
    Pending -->|No| Prior{"Already Cancelled?"}
    Prior -->|Yes| Done(["Return Cancelled order and refresh dashboard"])
    Prior -->|No| Conflict(["Return order status conflict"])
    Pending -->|Yes| Label{"Label exists or label request in progress?"}
    Label -->|Yes| Block(["Return 409. Existing carrier integration has no label void operation."])
    Label -->|No| Save[("Atomically save Cancelled status, Admin ID, time and previous status")]
    Save --> Changed{"Write succeeded?"}
    Changed -->|No| Read
    Changed -->|Yes| Stop["Block editing, rate selection and new fulfilment"]
    Stop --> Done
    class Start,Done frontend
    class Role,Pending,Prior,Label,Changed,Stop backend
    class Read,Save data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
```

### PostgreSQL relationship and migration

```mermaid
erDiagram
    SELLERS ||--o{ SELLER_CARRIERS : has
    CARRIERS ||--o{ SELLER_CARRIERS : permits
    SELLERS {
        id id PK "UUID or existing generated integer"
        string name
        string email UK
        id carrier_id FK "Legacy preferred carrier"
    }
    CARRIERS {
        id id PK "UUID or existing generated integer"
        string name
        string code UK "Normalized carrier code"
        string carrier_code UK "Legacy carrier code"
        string tracking_url_template "HTTPS tracking address"
        boolean is_active
    }
    SELLER_CARRIERS {
        id seller_id PK,FK
        id carrier_id PK,FK
        boolean is_active
        string assigned_by
        datetime created_at
        datetime updated_at
    }
```

The composite primary key prevents duplicate assignments. A partial index supports active carrier lookups. The migration matches the existing seller and carrier ID types, backfills legacy preferred-carrier references, preserves existing carrier account details and revoked assignments on reapplication, and registers the three preconfigured carrier integrations. Existing orders, shipment history, and documents remain in their original stores. Sellers without an active configured assignment need an Admin to grant one before their next rate comparison or new label.

### API and cache behavior

| Entry point | Behavior |
| --- | --- |
| `POST /api/v1/sellers`, `PATCH /api/v1/sellers/:id` | Admin can submit `carrierIds` as the full permission set. An empty array revokes all assignments. Omitting it leaves the set unchanged. |
| `GET /api/v1/carriers`, `POST /api/v1/carriers`, `PATCH /api/v1/carriers/:id` | Admin lists, creates, and edits carrier records. `isActive` controls availability. The existing DELETE endpoint deactivates the record and preserves its references. New records require a unique code and an HTTPS tracking URL template containing `{trackingNumber}`. Live rates require a configured carrier integration. |
| `GET /api/v1/carriers/permitted` | Seller receives active assigned carriers with their rate integration status. |
| `POST /api/v1/orders/:id/rates`, `POST /api/v1/orders/:id/rate` | Scope to the persisted order seller and recheck permissions before returning quotes or saving the selection. Only assigned carriers with a configured integration are queried for rates. |
| `POST /api/v1/orders/:id/shipments/labels` | Recheck the selected carrier before requesting a new label. A saved label can still be opened or retried after permissions change. |
| `PATCH /api/v1/orders/:id/status`, GraphQL `updateOrderStatus` | Admin cancellation requires a Pending unlabelled order with no unresolved label request. Conflict responses identify an in-progress request, a label that cannot be voided, or an ineligible order status. |

Permission checks read PostgreSQL on every operation. Redis keys use the seller ID, sorted permitted rate integration codes, and normalized shipment inputs. Only complete outcomes are cached for 60 seconds. Admin changes trigger best-effort quote invalidation. If Redis is unavailable, PostgreSQL checks and the permission-scoped key still enforce current assignments.

The carrier may already have accepted a request when a label response is lost. The mock's label generation is idempotent for fixed inputs. If a carrier response arrives and local persistence fails, the order retains its label reservation and can retry after two minutes. Admin cancellation rejects outstanding reservations. Carrier webhooks continue to follow the shipment transition table for existing shipments.

## Bulk jobs and public integrations

MongoDB owns the bulk job, its generation, row outcomes, and SQS publication schedule. It also owns external order identities, API key hashes, webhook subscriptions, and delivery history. PostgreSQL remains the authority for sellers, carrier assignments, and rate configurations. Redis distributes live notifications between API processes and stores scoped rate quotes. S3 holds private uploads and the existing tracking documents. OpenSearch receives the existing order projection for free-text retrieval. The source filter applies to authorized MongoDB orders, including OpenSearch results.

```mermaid
sequenceDiagram
    actor Seller
    participant UI as ShipHub dashboard
    participant API as Order API
    participant S3 as Private S3
    participant DB as MongoDB
    participant Queue as Bulk SQS
    participant Worker as Bulk worker
    Seller->>UI: Upload file and choose validation
    UI->>API: POST /api/v1/orders/bulk
    API->>S3: Store bounded file
    API->>DB: Save job and publication schedule
    API-->>UI: 202 with job ID
    Worker->>DB: Claim due publication
    Worker->>Queue: Send job ID and generation
    Queue->>Worker: Deliver message
    Worker->>DB: Lease job and persist row outcomes
    Worker-->>UI: Redis through API Socket.IO rooms
    UI->>API: Read progress and errors
    Seller->>UI: Confirm valid rows
    UI->>API: POST job confirmation
    API->>DB: Advance generation and queue valid rows
    Worker->>DB: Create idempotent orders and save progress
    Worker->>Queue: Acknowledge after durable processing
```

An import accepts up to 250 rows and 256 KiB. CSV supports quoted fields and JSON-encoded `senderAddress`, `receiverAddress`, and `dimensions` columns. JSON uploads are arrays of the normal order input. Structured imports require matching sender and receiver country codes and reuse seller product checks and carrier availability. A seller sees their own jobs. An administrator can specify an active seller for an import or a label API request.

The label worker consumes a separate queue. It uses the existing selected rates by default. The `cheapest` policy is an explicit instruction to select the lowest priced eligible rate for an order with no saved selection. Mixed-currency quotes require manual selection. Label creation rechecks quote eligibility and uses the existing reservation, carrier idempotency, shipment write, and tracking-document flow.

Carrier webhook processing validates the signature, stores events in shipment history, updates the order and dashboard view, and then notifies authorized rooms. Late milestones are preserved in the timeline without regressing the current status. Delivery failures and returns map to the existing `Exception` status where the domain transition permits it. The dashboard refreshes after reconnection and polls at a controlled interval when live events are unavailable.

### API and credentials

| Area | Endpoints |
| --- | --- |
| File imports | `POST /api/v1/orders/bulk`, `GET /api/v1/orders/bulk/:jobId`, `GET /api/v1/orders/bulk/:jobId/errors`, `POST /api/v1/orders/bulk/:jobId/confirm`, `POST /api/v1/orders/bulk/:jobId/retry` |
| Bulk labels | `POST /api/v1/orders/labels/bulk`, `GET /api/v1/orders/labels/bulk/:jobId`, `POST /api/v1/orders/labels/bulk/:jobId/retry` |
| Availability | `POST /api/v1/service-availability` and `POST /public/v1/service-availability` |
| Public orders | `POST` and `GET /public/v1/orders`, `POST /public/v1/orders/bulk`, `GET /public/v1/orders/bulk/:jobId`, `GET /public/v1/orders/:orderId`, `GET /public/v1/orders/:orderId/tracking` |
| Seller integration settings | `/api/v1/integrations/keys` and `/api/v1/integrations/webhooks` |

Bulk submissions require an `Idempotency-Key`. Retain it when retrying the same request. Bulk progress and row errors are private JSON responses. The public API accepts seller credentials in `Authorization: Bearer <key>`. The key is shown when created or rotated. MongoDB stores only its hash and applies a shared limit of 90 requests per key in a clock minute. External orders preserve their identity per seller, platform, and store, including when an order is deleted. The public API accepts generic order data. Platform-specific adapters require their own authorization and payload mapping. See the [OpenAPI specification](../client/public/openapi.yml).

Outgoing webhooks send the event ID, event type, timestamp, order ID, and applicable status. ShipHub signs the exact UTF-8 request bytes prefixed with `<X-ShipHub-Timestamp>.` using HMAC-SHA256. Compare the resulting `sha256=<hex>` value with `X-ShipHub-Signature` and deduplicate `X-ShipHub-Event-Id` after verification. The worker resolves public IPv4 addresses for HTTPS endpoints, checks them again for every delivery, and uses the checked address for the connection. The [IANA special-purpose IPv4 registry](https://www.iana.org/assignments/iana-ipv4-special-registry) lists ranges used to inform these restrictions. Network failures, HTTP 429, and server errors use bounded delivery retries. Delivery history shows the last outcome and attempt count.

### Local execution, AWS settings, and scaling

| Setting | Use |
| --- | --- |
| `AWS_REGION`, `BULK_UPLOAD_BUCKET`, `BULK_ORDER_QUEUE_URL`, `BULK_LABEL_QUEUE_URL` | Enable the API and both bulk job queues. The worker also needs the configured tracking queue for labels. |
| `REDIS_URL` | Connects API replicas and workers to shared real-time delivery. The frontend uses WebSocket transport and polls if events cannot reach it. |
| `OUTBOUND_WEBHOOK_KEY` | A stable 32-byte base64url key used to encrypt signing secrets. Set it on every process that writes order or shipment events and on the webhook worker. Keep it in Parameter Store or an equivalent secret store. |
| `WORKER_METRICS_PORT`, `WORKER_METRICS_HOST` | Enable the worker liveness and metrics listener. The host defaults to loopback. The LocalStack overlay exposes metrics only on the Compose network. |
| `POSTGRES_POOL_MAX` | Limits connections per process. Budget PostgreSQL connections across API replicas, workers, and migrations. The bulk ECS task uses a pool limit of three. |

Run `node --env-file-if-exists=.env server/index.js --bulk-worker` to run both local queues. Use `--bulk-worker=import` or `--bulk-worker=labels` to run one queue. Run `node --env-file-if-exists=.env server/index.js --webhook-worker` for outbound delivery. The existing database migration initializes new collections and indexes before AWS tasks start.

The [bulk CloudFormation template](../infra/aws/deploy/cloudformation/bulk-jobs.yml) defines private encrypted S3 storage with 30-day expiry, Standard queues and DLQs, least-privilege task roles, and backlog, age, and dead-letter alarms. Providing the immutable `WorkerImage` and the associated network, execution role, and SSM inputs enables independent Fargate services. Bulk consumers scale from one to four tasks per queue. Use the stack outputs for the optional API settings in `SHIPHUB_DEPLOY_SETTINGS`. When configuring Redis or webhooks, set `REDIS_URL_PARAMETER_ARN` or `OUTBOUND_WEBHOOK_KEY_PARAMETER_ARN` and authorize the API execution role to read those exact parameters. Existing tracking deployment and Budget controls remain in place.

Node.js Cluster is disabled. A single API process per ECS task keeps deployment and database connection limits predictable. The load balancer distributes requests across API tasks, and WebSocket transport with Redis pub/sub distributes room events without a polling-session affinity requirement. Import processing uses bounded sequential rows per queue consumer. Upload parsing stays in JavaScript with bounded input and slice-based CSV processing. In the local parser comparison, a persistent Worker Thread reduced event-loop delay during continuous parsing but added transfer overhead after the parser optimization. The worker spends much of a normal run waiting for MongoDB, SQS, S3, or carrier I/O.

### Local performance measurements

The existing k6 rates load profile used the same eight fixture orders and two sellers on baseline and candidate APIs, at six requests per second for 180 seconds. Each run completed 1,080 requests with zero endpoint failures or dropped iterations.

| Revision | Median | p95 | p99 |
| --- | ---: | ---: | ---: |
| Baseline | 24.57 ms | 32.98 ms | 40.76 ms |
| Candidate | 24.25 ms | 32.41 ms | 47.51 ms |

The candidate was slightly faster at p95 and slower at p99 in this local run. The workload measures the existing rate comparison API. Bulk throughput and ECS scaling require their own measurements.

For CSV and JSON parsing, three local runs each processed 500 alternating files of 250 rows and about 200–215 KiB. The table shows median measurements across the runs.

| Parser | Wall time | CPU time | Peak RSS | Event-loop p95 |
| --- | ---: | ---: | ---: | ---: |
| Initial direct parser | 1,846 ms | 2,419 ms | 200 MiB | 32.15 ms |
| Slice-based direct parser | 934 ms | 992 ms | 87 MiB | 12.84 ms |
| Slice-based parser with one persistent Worker Thread | 1,985 ms | 2,134 ms | 90 MiB | 2.20 ms |

These parser measurements deliberately batch several files per event-loop turn. A normal bulk consumer processes one file at a time and yields during database and network calls.

### Verification and recovery

```bash
npm run lint
npm run build
npm test
node infra/aws/deploy/planning/plan.mjs check
docker compose -p shiphub-local -f docker-compose.yml -f infra/aws/deploy/load/compose.yml ps
```

For a manual import check, upload the sample CSV after adjusting its shipment dates. Validate, download any errors, then confirm the valid rows. Keep the same job ID when rechecking progress. Select a created order, choose a rate through its fulfilment details, and use the table to generate and print its label. Run the existing [k6 performance workloads](../infra/aws/deploy/runbooks/performance-testing.md) against a dedicated stack.

A queued job remains discoverable in MongoDB during SQS failure. The worker republishes it after a failed attempt or an expired publication claim. If a worker stops, its lease and SQS visibility expire and another consumer resumes unfinished rows. The same row key prevents a repeated order insert. Permanent validation failures go into the error report, while transient failures receive bounded automatic retries and can be retried from the job. An expired upload requires a new file submission. Inspect SQS queue age and DLQ alarms, worker logs, and job status together before redriving messages. Completed jobs and stale generations are safe to receive again.

## Implementation references

- Authentication and seller password setup use [the browser auth client](../client/src/api/auth.ts), [the Set New Password screen](../client/src/components/SetSellerPassword.tsx), [the auth routes](../server/routes/auth.js), and [the auth service](../server/services/authService.js).
- Order creation uses [the order GraphQL resolver](../server/graphql/resolvers.js).
- Rate shopping and shipment rules are defined in [the rate service](../server/services/rateService.js), [the Redis cache](../server/services/rateCache.js), [the shipment service](../server/services/shipmentService.js), and [the shipment transition table](../server/constants/constant.js).
- Event delivery and acknowledgement use [the webhook route](../server/routes/webhooks.js), [the private Order Service API](../server/internalEventsApp.js), [the tracking processor](../tracking-service/processor.js), and [the SQS polling loop](../tracking-service/index.js).
- Deployment and monitoring are configured in [GitHub Actions CI](../.github/workflows/ci.yml), [Docker Compose](../docker-compose.yml), [the CloudFormation template](../infra/aws/tracking-events.yml), and [the Prometheus alert rules](../observability/prometheus-alerts.yml).
