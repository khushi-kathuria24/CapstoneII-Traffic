import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import cors from "cors";
import session from "express-session";
import MongoStore from "connect-mongo";
import mongoose from "mongoose";
import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import bcrypt from "bcryptjs";
import swaggerUi from "swagger-ui-express";
import { accessTokenLifetimeSeconds, createAccessToken, verifyAccessToken } from "./authTokens.js";

const app = express();
const port = process.env.PORT || 5000;
const clientUrl = process.env.CLIENT_URL || "http://localhost:5000";

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  password: { type: String, select: false },
  googleId: { type: String, index: true },
  avatar: String,
  role: { type: String, enum: ["admin", "operator"], default: "operator" }
}, { timestamps: true });
const User = mongoose.model("User", userSchema);
// hi paarth sehgal

app.use(cors({ origin: clientUrl, credentials: true }));
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || "development-only-session-secret",
  resave: false,
  saveUninitialized: false,
  store: process.env.MONGODB_URI ? MongoStore.create({ mongoUrl: process.env.MONGODB_URI }) : undefined,
  cookie: {
    httpOnly: true,
    sameSite: process.env.SECURE_COOKIES === "true" ? "none" : "lax",
    secure: process.env.SECURE_COOKIES === "true",
    maxAge: 1000 * 60 * 60 * 24 * 7
  }
}));
app.use(passport.initialize());
app.use(passport.session());

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser((id, done) => User.findById(id).then((user) => done(null, user)).catch(done));
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: process.env.GOOGLE_CALLBACK_URL || `${clientUrl}/auth/google/callback`
  }, async (_accessToken, _refreshToken, profile, done) => {
    try {
      const email = profile.emails?.[0]?.value;
      if (!email) return done(new Error("Google did not provide an email address."));
      const user = await User.findOneAndUpdate(
        { email },
        { $set: { name: profile.displayName, googleId: profile.id, avatar: profile.photos?.[0]?.value } },
        { new: true, upsert: true, setDefaultsOnInsert: true }
      );
      return done(null, user);
    } catch (error) { return done(error); }
  }));
}

const publicUser = (user) => ({ id: user.id, name: user.name, email: user.email, role: user.role, avatar: user.avatar });
const createAuthResponse = (user) => {
  const profile = publicUser(user);
  return {
    user: profile,
    accessToken: createAccessToken(profile),
    tokenType: "Bearer",
    expiresIn: accessTokenLifetimeSeconds
  };
};
const requireAuth = (req, res, next) => {
  if (req.isAuthenticated()) return next();
  const bearerMatch = req.get("authorization")?.match(/^Bearer\s+(\S+)$/i);
  if (!bearerMatch) return res.status(401).json({ message: "Authentication required." });
  try {
    const payload = verifyAccessToken(bearerMatch[1]);
    if (!payload.user || payload.user.id !== payload.sub) {
      return res.status(401).json({ message: "Invalid or expired bearer token." });
    }
    req.user = payload.user;
    return next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired bearer token." });
  }
};

const openApiDocument = {
  openapi: "3.0.3",
  info: {
    title: "Intelligent Traffic Violation Detection API",
    version: "1.0.0",
    description: "Authentication, session, health, and dashboard endpoints."
  },
  servers: [{ url: clientUrl }],
  components: {
    securitySchemes: {
      sessionCookie: { type: "apiKey", in: "cookie", name: "connect.sid" },
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Use the accessToken returned by signup, login, or demo login. Tokens expire after 15 minutes and cannot be revoked before expiry; logout clears the session cookie."
      }
    },
    schemas: {
      User: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          email: { type: "string", format: "email" },
          role: { type: "string", enum: ["admin", "operator"] },
          avatar: { type: "string", nullable: true }
        }
      },
      Error: {
        type: "object",
        properties: { message: { type: "string" } }
      },
      AuthResponse: {
        type: "object",
        required: ["user", "accessToken", "tokenType", "expiresIn"],
        properties: {
          user: { $ref: "#/components/schemas/User" },
          accessToken: { type: "string" },
          tokenType: { type: "string", enum: ["Bearer"] },
          expiresIn: { type: "integer", description: "Token lifetime in seconds.", example: 900 }
        }
      }
    }
  },
  paths: {
    "/api/health": {
      get: {
        tags: ["System"],
        summary: "Check API health",
        responses: {
          "200": {
            description: "API is healthy",
            content: { "application/json": { schema: { type: "object", properties: { status: { type: "string" }, service: { type: "string" } } } } }
          }
        }
      }
    },
    "/api/auth/signup": {
      post: {
        tags: ["Authentication"],
        summary: "Create an account",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["name", "email", "password"], properties: { name: { type: "string" }, email: { type: "string", format: "email" }, password: { type: "string", minLength: 6 } } } } }
        },
        responses: {
          "201": { description: "Account created", content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } },
          "400": { description: "Invalid request", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "Email already exists", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }
        }
      }
    },
    "/api/auth/login": {
      post: {
        tags: ["Authentication"],
        summary: "Sign in",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email" }, password: { type: "string" } } } } }
        },
        responses: {
          "200": { description: "Signed in", content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } },
          "401": { description: "Invalid credentials", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }
        }
      }
    },
    "/api/auth/demo": {
      post: {
        tags: ["Authentication"],
        summary: "Start a demo session",
        responses: {
          "200": { description: "Demo session started", content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } },
          "500": { description: "Demo session failed", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }
        }
      }
    },
    "/api/auth/me": {
      get: {
        tags: ["Authentication"],
        summary: "Get the current user",
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        responses: {
          "200": { description: "Current user", content: { "application/json": { schema: { type: "object", properties: { user: { $ref: "#/components/schemas/User" } } } } } },
          "401": { description: "Not authenticated", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }
        }
      }
    },
    "/api/auth/logout": {
      post: {
        tags: ["Authentication"],
        summary: "Sign out",
        security: [{ sessionCookie: [] }],
        responses: {
          "200": { description: "Signed out", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }
        }
      }
    },
    "/api/dashboard": {
      get: {
        tags: ["Dashboard"],
        summary: "Get dashboard data",
        security: [{ bearerAuth: [] }, { sessionCookie: [] }],
        responses: {
          "200": { description: "Dashboard data", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string" } } } } } },
          "401": { description: "Not authenticated", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }
        }
      }
    },
    "/auth/google": {
      get: {
        tags: ["Authentication"],
        summary: "Start Google OAuth",
        responses: {
          "302": { description: "Redirects to Google" },
          "503": { description: "Google OAuth is not configured" }
        }
      }
    }
  }
};

app.get("/api/openapi.json", (_req, res) => res.json(openApiDocument));
app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(openApiDocument, {
  customSiteTitle: "Traffic API Documentation"
}));

app.get("/api/health", (_req, res) => res.json({ status: "ok", service: "traffic-violation-api" }));
app.post("/api/auth/signup", async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password || password.length < 6) return res.status(400).json({ message: "Name, email, and a password of at least 6 characters are required." });
    if (await User.findOne({ email })) return res.status(409).json({ message: "An account with this email already exists." });
    const user = await User.create({ name, email, password: await bcrypt.hash(password, 12), role: "operator" });
    req.login(user, (error) => error ? res.status(500).json({ message: "Unable to start your session." }) : res.status(201).json(createAuthResponse(user)));
  } catch (error) { res.status(500).json({ message: "Unable to create account." }); }
});
app.post("/api/auth/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const user = await User.findOne({ email }).select("+password");
    const isDemo = email === "demo@traffic.ai" && password === "Demo@123";
    if (!user && isDemo) {
      const demo = await User.create({ name: "Demo Operator", email, password: await bcrypt.hash(password, 12), role: "admin" });
      return req.login(demo, (error) => error ? res.status(500).json({ message: "Unable to start your session." }) : res.json(createAuthResponse(demo)));
    }
    if (!user || !user.password || !(await bcrypt.compare(password, user.password))) return res.status(401).json({ message: "Invalid email or password." });
    req.login(user, (error) => error ? res.status(500).json({ message: "Unable to start your session." }) : res.json(createAuthResponse(user)));
  } catch (error) { res.status(500).json({ message: "Unable to sign in." }); }
});
app.post("/api/auth/demo", async (req, res) => {
  try {
    const email = "demo@traffic.ai";
    const demo = await User.findOneAndUpdate(
      { email },
      {
        $set: {
          name: "Demo Operator",
          email,
          password: await bcrypt.hash("Demo@123", 12),
          role: "admin"
        }
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    req.login(demo, (error) => error
      ? res.status(500).json({ message: "Unable to start the demo session." })
      : res.json(createAuthResponse(demo)));
  } catch (error) {
    console.error("Demo login failed:", error);
    res.status(500).json({ message: "Unable to start the demo session." });
  }
});
app.get("/auth/google", (req, res, next) => process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
  ? passport.authenticate("google", { scope: ["profile", "email"] })(req, res, next)
  : res.status(503).send("Google OAuth is not configured. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the server environment."));
app.get("/auth/google/callback", passport.authenticate("google", { failureRedirect: `${clientUrl}?authError=google` }), (_req, res) => res.redirect(clientUrl));
app.get("/api/auth/me", requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));
app.post("/api/auth/logout", (req, res) => req.logout((error) => error ? res.status(500).json({ message: "Unable to sign out." }) : req.session.destroy(() => res.json({ message: "Signed out." }))));
app.get("/api/dashboard", requireAuth, (_req, res) => res.json({ message: "Dashboard data is available." }));

const clientDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/dist");
app.use(express.static(clientDist));
app.get("*", (_req, res) => res.sendFile(path.join(clientDist, "index.html")));

async function start() {
  if (process.env.MONGODB_URI) await mongoose.connect(process.env.MONGODB_URI);
  app.listen(port, () => console.log(`Traffic API listening on port ${port}`));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error) => { console.error("Unable to start server:", error); process.exit(1); });
}

export { app };
