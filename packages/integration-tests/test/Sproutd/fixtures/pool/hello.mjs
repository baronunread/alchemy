// A plain Worker: no Effect, bundled as it is.
export default {
  fetch(_request, env) {
    return new Response(`${env.GREETING ?? "hello"} from sproutd\n`);
  },
};
