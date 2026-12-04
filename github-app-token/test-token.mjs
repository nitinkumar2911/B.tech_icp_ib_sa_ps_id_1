import "dotenv/config";

const token = process.env.GITHUB_APP_TOKEN;
if (!token) {
  throw new Error("Set GITHUB_APP_TOKEN in .env before testing.");
}

const response = await fetch(
  "https://api.github.com/installation/repositories",
  {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  }
);

if (!response.ok) {
  throw new Error(
    `GitHub token validation failed: ${response.status} ${response.statusText}`
  );
}

const result = await response.json();
console.log(
  `Token is valid; ${result.total_count} installation repositories are accessible.`
);
