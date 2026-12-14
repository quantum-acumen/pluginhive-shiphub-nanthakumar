# 10. End-to-end application flowcharts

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

The Order Service owns authentication, orders, and shipment status. The Tracking Service owns its event ledger and document index. Carrier Mock provides quotes and labels and sends signed shipment updates.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Web["React web app"] -->|"REST and GraphQL"| Order["Order Service"]
    Order -.->|"Socket.IO status updates"| Web
    Order -->|"Users, orders, shipments"| Mongo[("MongoDB")]
    Order -->|"Seller and carrier references"| OrderDB[("Order PostgreSQL")]
    Order -->|"Rate lookups"| Redis[("Redis")]
    Order -->|"Quotes and labels"| Carrier["Carrier Mock"]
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
    class Web frontend
    class Order,Carrier,Tracking backend
    class Mongo,OrderDB,Redis,TrackingDB data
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
    Dashboard --> Create["Create assigned or seller-owned order"]
    Create --> Save[("MongoDB stores Pending order")]
    Save --> Quote["Compare carrier rates and select a quote"]
    Quote --> Ship["Create label and tracking number, then generate manifest"]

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

    class SignIn,Unauthorized,Setup,Dashboard,Create,Quote,Refresh frontend
    class Auth,Valid,SetupRequired,SetupToken,Token,Ship,Carrier,Ingest,Worker,Document,Update backend
    class Save,ViewDB,Ledger data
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
    Key -->|Yes| Match{"Same request as before?"}
    Match -->|Yes| Existing(["Display existing order and current status"])
    Match -->|No| Conflict(["Return idempotency conflict"])
    Key -->|No| Store[("Insert Pending order in MongoDB")]
    Store --> Saved{"Order saved?"}
    Saved -->|Yes| Pending(["Display new order as Pending"])
    Saved -->|No| Concurrent{"Concurrent insert with the same key?"}
    Concurrent -->|Yes| Match
    Concurrent -->|No| Failed(["Show save failure"])

    class Role,Choose,SellerError,AdminForm,SellerForm,Submit,FormError,Existing,Pending,Failed frontend
    class Active,Validate,Key,Match,Conflict,Saved,Concurrent backend
    class Check,Store data
    classDef frontend fill:#dbeafe,stroke:#2563eb,color:#102a56
    classDef backend fill:#dcfce7,stroke:#15803d,color:#123923
    classDef data fill:#ede9fe,stroke:#7c3aed,color:#352069
    classDef aws fill:#fef3c7,stroke:#b45309,color:#522b09
    classDef monitoring fill:#ccfbf1,stroke:#0f766e,color:#134e4a
    classDef operations fill:#e2e8f0,stroke:#475569,color:#1e293b
```

## C. Carrier rate comparison

The service queries SwiftShip, ParcelPost, and GreenFreight in parallel on a cache miss. Retry and circuit decisions apply per carrier. A breaker opens after three consecutive failed operations and allows one half-open probe after 15 seconds.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 24, "rankSpacing": 30}}}%%
flowchart TD
    Start(["Start with a Pending order"]) --> Form["Enter length, width, and height in cm"]
    Form --> Check{"Order scope and dimensions valid?"}
    Check -->|No| Fix["Show validation or order error"]
    Fix --> Form
    Check -->|Yes| Lookup[("Look up rate key in Redis when available")]
    Lookup --> Hit{"Cached result returned?"}
    Hit -->|Yes| Show["Display available rates"]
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
    Cache -->|"Return even if cache write fails"| Show
    All -->|No| Any{"Any quotes available?"}
    Any -->|No| NoRates["Show 503 and allow retry"]
    NoRates --> Form
    Any -->|Yes| Partial["Report unavailable carriers with the partial result"]
    Partial --> Show

    Show --> Choose["Select a carrier rate"]
    Choose --> Current{"Quote still available on recheck?"}
    Current -->|No| Refresh["Show 409 for stale quote and request fresh rates"]
    Refresh --> Form
    Current -->|Yes| Save[("Save selected rate in MongoDB")]
    Save --> End(["Rate selected"])

    class Form,Fix,Show,NoRates,Choose,Refresh frontend
    class Check,Hit,Parallel,Gate,Call,OK,Retry,Backoff,Record,Success,Unavailable,Merge,All,Any,Partial,Current backend
    class Lookup,Cache,Save data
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
    Label --> Ready{"Label created by carrier or already saved?"}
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
    class Label,Ready,LabelEvent,LabelSent,LabelAvailable,CanManifest,ManifestEvent,ManifestSent,ManifestAvailable,Worker,Pickup,Transit,Delivery,Delivered,Exception,Resume,Hold,Cancelled backend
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

## Implementation references

- Authentication and seller password setup use [the browser auth client](../client/src/api/auth.ts), [the Set New Password screen](../client/src/components/SetSellerPassword.tsx), [the auth routes](../server/routes/auth.js), and [the auth service](../server/services/authService.js).
- Order creation uses [the order GraphQL resolver](../server/graphql/resolvers.js).
- Rate shopping and shipment rules are defined in [the rate service](../server/services/rateService.js), [the Redis cache](../server/services/rateCache.js), [the shipment service](../server/services/shipmentService.js), and [the shipment transition table](../server/constants/constant.js).
- Event delivery and acknowledgement use [the webhook route](../server/routes/webhooks.js), [the private Order Service API](../server/internalEventsApp.js), [the tracking processor](../tracking-service/processor.js), and [the SQS polling loop](../tracking-service/index.js).
- Deployment and monitoring are configured in [GitHub Actions CI](../.github/workflows/ci.yml), [Docker Compose](../docker-compose.yml), [the CloudFormation template](../infra/aws/tracking-events.yml), and [the Prometheus alert rules](../observability/prometheus-alerts.yml).
