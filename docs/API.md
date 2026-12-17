# TrustPay Escrow — API & Contract Specification 📖

This document details the REST API endpoints served by the Express backend and the smart contract functions exposed by the Soroban Rust contract.

---

## 1. Express Backend REST API Reference

**Base URL:** `http://localhost:5000/api/v1` (Default local development)

### Headers
- `Content-Type: application/json`
- `x-stellar-pubkey: <Stellar Wallet Public Key>` (Authentication header for restricted endpoints)

---

### 1.1 Project Endpoints

#### `POST /projects`
Synchronize a newly created on-chain escrow project into the off-chain Supabase database.

**Request Body:**
```json
{
  "contractProjectId": 1,
  "title": "Fullstack Web3 Dashboard Development",
  "description": "Building a custom Soroban escrow management interface.",
  "clientAddress": "G...CLIENT",
  "freelancerAddress": "G...FREELANCER",
  "arbiterAddress": "G...ARBITER",
  "tokenAddress": "C...USDC",
  "totalAmount": "1000000000",
  "yieldEnabled": true,
  "milestones": [
    { "title": "Milestone 1: UI Mockups", "amount": "500000000" },
    { "title": "Milestone 2: Soroban Integration", "amount": "500000000" }
  ]
}
```

**Response (201 Created):**
```json
{
  "success": true,
  "projectId": "proj_987654321",
  "contractProjectId": 1,
  "status": "Active"
}
```

---

#### `GET /projects`
List projects filtered by wallet address or state.

**Query Parameters:**
- `role`: `client` | `freelancer` | `arbiter`
- `address`: `G...` (Stellar public key)
- `status`: `Active` | `Disputed` | `Completed`

**Response (200 OK):**
```json
{
  "success": true,
  "count": 1,
  "data": [
    {
      "id": "proj_987654321",
      "contractProjectId": 1,
      "title": "Fullstack Web3 Dashboard Development",
      "status": "Active",
      "totalAmount": "1000000000",
      "clientAddress": "G...CLIENT",
      "freelancerAddress": "G...FREELANCER"
    }
  ]
}
```

---

### 1.2 Proposal Endpoints

#### `POST /proposals`
Submit a proposal for an unassigned project space.

**Request Body:**
```json
{
  "projectId": "proj_987654321",
  "freelancerAddress": "G...FREELANCER",
  "coverNote": "I have 4 years of Soroban and Next.js development experience.",
  "estimatedDays": 14,
  "portfolioLinks": ["https://github.com/developer"]
}
```

---

### 1.3 Attachment & File Endpoints

#### `POST /attachments/upload`
Generate a presigned upload URL or upload file attachments for milestone deliverables.

**Request Body (Multipart Form-Data):**
- `file`: Binary file (PDF, PNG, JPG, ZIP - max 10MB)
- `projectId`: `proj_987654321`
- `milestoneIndex`: `0`

---

### 1.4 Review & Reputation Endpoints

#### `POST /api/projects/:id/reviews`
Requires a session. The client and the freelancer of a `completed` project may each submit one review of the other.

**Request Body:**
```json
{
  "rating": 5,
  "comment": "Great work",
  "skills": ["Smart Contract Development"],
  "signature": "<optional base64 or hex Ed25519 signature>"
}
```
Instead of `rating`, send `quality`, `communication` and `timeliness` (integers 1-5); the overall rating is their mean rounded to one decimal.

`signature` covers the UTF-8 bytes of this JSON, without whitespace and with keys in this order, signed directly or via SEP-53 (`signMessage`). `comment` and `skills` are trimmed first, and a missing comment is `""`:
```json
{"project_id":"...","reviewer":"G...","reviewee":"G...","rating":5,"comment":"Great work","skills":["Smart Contract Development"]}
```

| Status | Reason |
|---|---|
| `400` | Invalid body or signature, or the project is not completed |
| `403` | Caller is not the project's client or freelancer |
| `409` | Caller already reviewed this project |

#### `GET /api/projects/:id/reviews`
Returns `{ "reviews": [...] }`. Private projects return `404` to non-participants. `verified` marks signed reviews.

#### `GET /api/users/:address/reputation`
Returns `{ "reputation": { ... } }` with `average_rating` (`null` without reviews), `review_count`, `completed_escrows`, `disputed_escrows`, `total_escrows`, `total_settled_volume` (nominal sum across tokens), `settled_volume_by_token`, `total_volume_usdc` and `reviews`. Reviews of private projects count towards the average but are not listed.

---

### 1.5 Dispute Endpoints

All endpoints require a session.

| Endpoint | Allowed callers | Notes |
|---|---|---|
| `POST /api/disputes` | Project client, freelancer | Body: `project_id`, `reason`, optional `milestone_id`. One open dispute per project. |
| `GET /api/disputes` | Any session | Query: `status` (`open`/`resolved`), `page`, `limit`. Platform arbiters see every dispute, others only those on their projects. |
| `GET /api/disputes/:id` | Participants, arbiters | Includes `evidence` and participant addresses. |
| `POST /api/disputes/:id/evidence` | Project client, freelancer | Body: `file_name`, `file_url` (`http(s)://` or `ipfs://`), optional `file_type`, `file_size`, `content_hash`, `description`. |
| `PATCH /api/disputes/:id/resolve` | Assigned or platform arbiter | Body: `resolution_details`. Parties to the dispute are rejected even if they hold the arbiter role. |

Resolving through the API records the ruling. The project stays `disputed` until the settlement is indexed on-chain (`project.resolved` or `dispute.timeout`), which also closes any dispute that is still open.

---

## 2. Soroban Smart Contract Interface (Rust / WASM)

**Contract Module:** `contracts/trustpay-escrow/src/lib.rs`

### 2.1 State-Changing Contract Functions

#### `create_project`
```rust
pub fn create_project(
    env: Env,
    client: Address,
    freelancer: Address,
    arbiter: Address,
    token: Address,
    milestone_amounts: Vec<i128>,
    yield_enabled: bool,
) -> u64
```
- **Description:** Transfers total milestone funds from `client` to contract address, computes principal liquidity splits, initializes state to `ProjectState::Active`, and returns unique `project_id` (u64).
- **Authentication:** `client.require_auth()` required.

---

#### `submit_milestone`
```rust
pub fn submit_milestone(
    env: Env,
    project_id: u64,
    milestone_index: u32,
)
```
- **Description:** Updates milestone state from `MilestoneState::Pending` to `MilestoneState::Submitted`.
- **Authentication:** `freelancer.require_auth()` required.

---

#### `approve_milestone`
```rust
pub fn approve_milestone(
    env: Env,
    project_id: u64,
    milestone_index: u32,
    rating: Option<u32>,
)
```
- **Description:** Transfers milestone token amount directly to `freelancer`. If all milestones are approved, project state transitions to `Completed` and yield is accrued.
- **Authentication:** `client.require_auth()` required.

---

#### `raise_dispute`
```rust
pub fn raise_dispute(
    env: Env,
    project_id: u64,
)
```
- **Description:** Transitions project state from `Active` to `Disputed`. Pauses further milestone payout requests.
- **Authentication:** `client.require_auth()` or `freelancer.require_auth()` required.

---

#### `resolve_dispute`
```rust
pub fn resolve_dispute(
    env: Env,
    project_id: u64,
    client_amount: i128,
    freelancer_amount: i128,
)
```
- **Description:** Settles remaining escrow balance between `client` and `freelancer` based on arbiter decision. Ensures `client_amount + freelancer_amount == remaining_balance`. Transitions state to `Completed`.
- **Authentication:** `arbiter.require_auth()` required.

---

### 2.2 Read-Only Query Functions

#### `get_project`
```rust
pub fn get_project(env: Env, project_id: u64) -> Project
```
- Returns complete `Project` struct (client, freelancer, arbiter, token, milestone array, state, yield parameters).
