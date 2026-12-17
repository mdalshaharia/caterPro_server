import { createRemoteJWKSet, jwtVerify } from "jose";
import { ObjectId } from "mongodb";
import { getAuthBaseURL } from "../auth/auth.js";

// BetterAuth's Mongo adapter may store ids as strings or ObjectIds depending on
// the generated id format, so look up by every plausible form.
export async function findUserById(db, id) {
  if (!id) return null;
  const or = [{ _id: id }, { id: String(id) }];
  if (ObjectId.isValid(id)) or.push({ _id: new ObjectId(id) });
  return db.collection("user").findOne({ $or: or });
}

let jwks = null;

function getJWKS() {
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${getAuthBaseURL()}/api/auth/jwks`));
  }
  return jwks;
}

// Verifies the BetterAuth JWT (signature via JWKS, issuer/audience = auth base URL),
// then loads the user from MongoDB so role/isActive changes apply immediately
// instead of waiting for the short-lived JWT to expire.
export function verifyAuth(db) {
  return async (req, res, next) => {
    try {
      const header = req.get("authorization") || "";
      const [scheme, token] = header.split(" ");
      if (scheme !== "Bearer" || !token) {
        return res.status(401).json({ message: "Authentication required" });
      }

      const baseURL = getAuthBaseURL();
      const { payload } = await jwtVerify(token, getJWKS(), {
        issuer: baseURL,
        audience: baseURL,
      });

      const userId = payload.id || payload.sub;
      if (!userId) {
        return res.status(401).json({ message: "Invalid token payload" });
      }

      const user = await findUserById(db, userId);
      if (!user) {
        return res.status(401).json({ message: "User no longer exists" });
      }
      if (user.isActive === false) {
        return res.status(403).json({ message: "Account is deactivated" });
      }

      req.user = user;
      req.userId = user.id ?? String(user._id);
      return next();
    } catch {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
  };
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: "Authentication required" });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ message: "Insufficient permissions" });
    }
    return next();
  };
}
