# Getting started

You need Node.js 22 or later for the code samples. They use no packages, and you can copy them into your own program. In another
language, do the same steps: everything here is a published standard.

## 1. Get a sandbox

Ask your contact at the CRM for a sandbox. We make it for you: a clinic with a few made-up records, whose first admin is the
person you name. That person sees the notice "This is a sandbox" on every page.

- Use made-up data only. Never put a real person's name, phone number or e-mail address into a sandbox, and do not publish a
  sandbox's web form: it works, so real people could fill it in.
- A sandbox can never be connected to a booking system or a messaging service. Webhooks work as they do at a clinic.
- Client ids, keys and records of a sandbox work only there. For a clinic you get a new client id.
- A sandbox cannot be emptied. Ask for a new one instead. You may use the same key pair, but the client id is new.

## 2. Make a key pair

There is no shared password. You make a key pair, keep the private key, and give only the public key away. This program makes one:

[samples/make-key.mjs](samples/make-key.mjs)

Keep the private key in a secret store. If it is lost or seen by somebody else, make a new pair and ask the clinic to change the
key at once.

Three kinds of keys are accepted: ES256 (an EC key on the curve P-256, as above), EdDSA (Ed25519), and RS256 (RSA, 2048 bits or
more). The kind of the registered key decides which one your signatures must use.

## 3. Have the client registered

The clinic's administrator registers your client; in a sandbox this is your own admin. You cannot do it with your key.
**There is no screen for it yet.** Until it exists, the administrator asks us, and we help them.

Give the administrator:

- your **public** key, in the form `make-key.mjs` prints it, and never the private one;
- a name for the client, and a sentence that says what it is for;
- the rights your program needs, and no others.

You get back your **client id**, which starts with `sc1.`

**For administrators: never type your sign-in codes into a program or page a partner gives you.** A partner never needs them, and never
needs the cookie of your browser. Whoever asks for one of these can do everything you can do.

In the reference, the routes behind this are marked "(staff only)": `POST /v1/service-clients` and
`PUT /v1/service-clients/{id}/grants`.

**What a client can get today is limited.** It gets one of the clinic's roles, and there is no way yet to make a role of one's own.
The ready roles are made for people: `Front desk`, for example, can read Contacts but also change them. None of them holds
`changes.view` or `webhooks.manage`, so the change feed and webhooks answer 403 until the clinic can give those rights. A client can
never hold the rights to manage roles, staff, sign-in, security or other clients.

## 4. Get a token and make the first call

Your program signs a short statement with its private key, sends it to the token address, and gets an access token for 15 minutes.
This client does that, and handles waiting and repeating too:

[samples/client.mjs](samples/client.mjs)

And this is the first call. It prints the ids of five Contacts:

[samples/first-call.mjs](samples/first-call.mjs)

What the statement (a JWT) must hold:

| Part | Value |
|---|---|
| `alg` in the header | the kind of your key: `ES256`, `EdDSA` or `RS256` |
| `iss` and `sub` | your client id |
| `aud` | the token address, exactly as you were given it |
| `iat` | now, in seconds. It may be at most 60 seconds ahead of our clock |
| `exp` | at most 300 seconds after `iat` |

Send it as a form (`application/x-www-form-urlencoded`) with `grant_type` = `client_credentials`, `client_id`,
`client_assertion_type` = `urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and `client_assertion` = the JWT.

**When the token is refused** you always get 401 `invalid_client`, whatever the reason: the answer must not help somebody who is
guessing. Check in this order: the client id, the `aud` value, the clock of your server, and whether the private key belongs to the
registered public key. If all are right, ask the clinic whether the client is disabled.

Use one token until it is nearly over. Do not fetch a new one for every call: token calls are limited too.

## 5. Change your key

Change the key once in a while, and at once if it may have been seen. Send the new public key to the clinic; a staff member calls
`POST /v1/service-clients/{id}/rotate-key` (there is no screen for it yet either: the clinic asks us). For 24 hours both keys work, so you can change your program without a gap. The staff
member can end the old key earlier. During the 24 hours a second change is refused with 409 `key_overlap_active`.

Disabling a client is final and works from its next request on. A new client is needed afterwards.
