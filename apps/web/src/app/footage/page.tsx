import { FootageLibrary } from "@/footage/library";

export default async function FootagePage({
	searchParams,
}: {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const params = await searchParams;
	const value = (key: string) =>
		typeof params[key] === "string" ? params[key] : "";
	const shot = value("shot");
	let tab = value("tab") === "hypit" ? "understanding" : value("tab");
	if (
		tab === "understanding" &&
		(["catalog", "export"].includes(value("view")) || value("catalog") === "1")
	)
		tab = "shots";
	if (tab === "understanding" && (value("view") === "produce" || value("task")))
		tab = value("task") ? "projects" : "assets";
	return (
		<FootageLibrary
			initialView={{
				tab: shot
					? "shots"
					: [
								"sources",
								"shots",
								"jobs",
								"assets",
								"projects",
								"understanding",
							].includes(tab)
						? tab
						: "shots",
				selected: shot || null,
				materialSource: value("source"),
				task: value("task"),
				usage: value("usage"),
				asset: value("asset"),
				filters: {
					sku: value("sku"),
					source: value("original"),
					speech: value("speech"),
					tier: ["exact", "related", "weak"].includes(value("tier"))
						? value("tier")
						: "",
					distinct: value("distinct") === "1",
					more: value("more"),
					min: value("min"),
					max: value("max"),
					featured: value("featured") === "1",
				},
				query: value("q"),
				status: value("status"),
				role: value("role"),
			}}
		/>
	);
}
