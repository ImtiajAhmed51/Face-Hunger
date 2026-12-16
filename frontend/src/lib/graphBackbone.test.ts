import { expect, it } from "vitest";
import { graphBackbone } from "./graphBackbone";

it("keeps the strongest paths across disconnected groups without a redundant cycle", () => {
  const edge = (a: number, b: number, pictures: number) => ({ a, b, pictures });
  const links = [edge(1, 2, 10), edge(2, 3, 8), edge(1, 3, 4), edge(4, 5, 1)];
  expect([...graphBackbone(links)]).toEqual([links[0], links[1], links[3]]);
});
