import { libraryHeaders } from "./library-session";

export async function api<T>(
	path: string,
	method = "GET",
	body?: unknown,
): Promise<T> {
	const response = await fetch(`/api/footage/${path}`, {
		method,
		headers: {
			...libraryHeaders(),
			"x-requested-with": "moirai-footage",
			...(body
				? {
						"content-type":
							body instanceof File
								? "application/octet-stream"
								: "application/json",
					}
				: {}),
		},
		body: body instanceof File ? body : body ? JSON.stringify(body) : undefined,
		cache: "no-store",
	});
	const value = await response.json();
	if (!response.ok)
		throw new Error(
			value.error === "revision_conflict"
				? "内容已更新，请重新载入后再操作。"
				: (value.error ?? "操作失败"),
		);
	return value as T;
}
