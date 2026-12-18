import '../../assets/app.css';
import { mount } from 'svelte';
import { setHost } from '../../lib/host';
import App from './App.svelte';
import { pageHost } from './page-host';

const host = pageHost();
setHost(host);
mount(App, { target: host.root });
